"""SQLite connection manager (thread-local WAL pooling) and base repository."""
from __future__ import annotations

import atexit
from contextlib import contextmanager
import os
import sqlite3
import sys
import threading
import time
import weakref
from typing import Iterator, Optional

from api.ai.repos.helpers import normalize_for_match
from api.logger import logger
from api.privacy import redact


_BUSY_TIMEOUT_MS = 15000
_CONNECT_TIMEOUT_SECONDS = 15.0
_CLOSE_READ_WAIT_TIMEOUT_SECONDS = 1.0

_LIVE_MANAGERS_LOCK = threading.Lock()
_LIVE_MANAGERS: "weakref.WeakSet[DatabaseManager]" = weakref.WeakSet()


def _log_cleanup_error(action: str, exc: Exception) -> None:
    if sys is None or sys.is_finalizing():
        return
    if logger is None or redact is None:
        return
    try:
        logger.debug("{}: {}", action, redact(exc))
    except (OSError, RuntimeError, ValueError):
        return


def _close_all_managers() -> None:
    with _LIVE_MANAGERS_LOCK:
        managers = list(_LIVE_MANAGERS)
    for mgr in managers:
        try:
            mgr.close()
        except Exception as exc:
            _log_cleanup_error("退出阶段关闭 SQLite 连接管理器失败", exc)


atexit.register(_close_all_managers)


class _ThreadConnHolder:
    """Owns one thread's SQLite connection and closes it on thread exit or explicit close."""

    def __init__(
        self,
        conn: sqlite3.Connection,
        owner_ref: "weakref.ref[DatabaseManager]",
        key: int,
    ) -> None:
        self.conn = conn
        self._owner_ref = owner_ref
        self._key = key
        self._closed = False
        self.tx_depth = 0

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        owner = self._owner_ref()
        if owner is not None:
            owner._unregister_holder(self._key, self)
        try:
            self.conn.close()
        except Exception as exc:
            _log_cleanup_error("关闭线程 SQLite 连接失败", exc)

    def __del__(self) -> None:
        self.close()


_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS Folders (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  Name TEXT NOT NULL,
  ParentId INTEGER DEFAULT 0,
  CreateTime TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS AIResponses (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  Question TEXT NOT NULL,
  NormQuestion TEXT NOT NULL DEFAULT '',
  Options TEXT DEFAULT '',
  QuestionType TEXT DEFAULT '',
  Answer TEXT NOT NULL,
  Explanation TEXT DEFAULT '',
  ModelName TEXT DEFAULT '',
  CreateTime TEXT DEFAULT (datetime('now')),
  FolderId INTEGER DEFAULT 0,
  FolderName TEXT DEFAULT '默认文件夹',
  IsAi INTEGER DEFAULT 1,
  IsPendingCorrection INTEGER DEFAULT 0,
  Importance INTEGER DEFAULT 0,
  Mastery INTEGER DEFAULT 0,
  Difficulty INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ai_responses_folder ON AIResponses (FolderId, Id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_responses_pending ON AIResponses (IsPendingCorrection, Id DESC);

CREATE TABLE IF NOT EXISTS QuestionPracticeHistory (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  QuestionId INTEGER NOT NULL,
  UserAnswer TEXT NOT NULL DEFAULT '',
  IsCorrect INTEGER DEFAULT 0,
  Note TEXT DEFAULT '',
  Source TEXT DEFAULT 'practice',
  CreateTime TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_practice_question ON QuestionPracticeHistory (QuestionId, Id DESC);

CREATE TABLE IF NOT EXISTS StudySubjects (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  Name TEXT NOT NULL,
  Description TEXT DEFAULT '',
  CreateTime TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS StudyGraphNodes (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SubjectId INTEGER NOT NULL,
  NodeKey TEXT NOT NULL,
  Name TEXT NOT NULL,
  Summary TEXT DEFAULT '',
  Mastery INTEGER DEFAULT 0,
  ParentId INTEGER,
  SortOrder INTEGER DEFAULT 0,
  ForgettingStage INTEGER DEFAULT 0,
  LastReviewedAt TEXT
);
CREATE INDEX IF NOT EXISTS idx_study_nodes_subject ON StudyGraphNodes (SubjectId, SortOrder, Id);

CREATE TABLE IF NOT EXISTS StudyGraphEdges (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SubjectId INTEGER NOT NULL,
  FromId INTEGER NOT NULL,
  ToId INTEGER NOT NULL,
  Relation TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_study_edges_subject ON StudyGraphEdges (SubjectId);

CREATE TABLE IF NOT EXISTS QuestionKnowledgeNodes (
  QuestionId INTEGER NOT NULL,
  NodeId INTEGER NOT NULL,
  PRIMARY KEY (QuestionId, NodeId)
);
CREATE INDEX IF NOT EXISTS idx_qkn_node ON QuestionKnowledgeNodes (NodeId);

CREATE TABLE IF NOT EXISTS StudyActivity (
  Id INTEGER PRIMARY KEY AUTOINCREMENT,
  SubjectId INTEGER NOT NULL,
  Kind TEXT NOT NULL,
  Names TEXT DEFAULT '[]',
  QuestionCount INTEGER DEFAULT 0,
  CorrectCount INTEGER DEFAULT 0,
  CreateTime TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_study_activity_subject ON StudyActivity (SubjectId, CreateTime DESC, Id DESC);

CREATE TABLE IF NOT EXISTS RequestLogs (
  LogId INTEGER PRIMARY KEY AUTOINCREMENT,
  RequestId TEXT NOT NULL,
  Timestamp TEXT NOT NULL,
  Method TEXT NOT NULL,
  Path TEXT NOT NULL,
  Status INTEGER DEFAULT 200,
  ResponseTime INTEGER DEFAULT 0,
  RequestBody TEXT DEFAULT '',
  ResponseBody TEXT DEFAULT '',
  Stage TEXT NOT NULL DEFAULT 'completed',
  LocalSearch TEXT DEFAULT '',
  ModelName TEXT DEFAULT '',
  Reasoning TEXT DEFAULT '',
  SearchTraces TEXT DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_request_logs_req ON RequestLogs (RequestId);

CREATE TABLE IF NOT EXISTS DailyRequestCounts (
  Day TEXT PRIMARY KEY,
  Count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS AgentSessions (
  Id TEXT PRIMARY KEY,
  Title TEXT NOT NULL,
  MessagesJson TEXT NOT NULL DEFAULT '[]',
  Summary TEXT NOT NULL DEFAULT '',
  SummaryCursor INTEGER NOT NULL DEFAULT 0,
  UpdatedAt TEXT NOT NULL,
  CreateTime TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated ON AgentSessions (UpdatedAt DESC);
"""

_FTS5_TRIGRAM_SCHEMA_SQL = """
CREATE VIRTUAL TABLE IF NOT EXISTS AIResponsesFts USING fts5(
  Question,
  Answer,
  Options,
  Explanation,
  content='AIResponses',
  content_rowid='Id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS ai_responses_fts_ai AFTER INSERT ON AIResponses BEGIN
  INSERT INTO AIResponsesFts(rowid, Question, Answer, Options, Explanation)
  VALUES (new.Id, new.Question, new.Answer, new.Options, new.Explanation);
END;
CREATE TRIGGER IF NOT EXISTS ai_responses_fts_ad AFTER DELETE ON AIResponses BEGIN
  INSERT INTO AIResponsesFts(AIResponsesFts, rowid, Question, Answer, Options, Explanation)
  VALUES ('delete', old.Id, old.Question, old.Answer, old.Options, old.Explanation);
END;
CREATE TRIGGER IF NOT EXISTS ai_responses_fts_au AFTER UPDATE ON AIResponses BEGIN
  INSERT INTO AIResponsesFts(AIResponsesFts, rowid, Question, Answer, Options, Explanation)
  VALUES ('delete', old.Id, old.Question, old.Answer, old.Options, old.Explanation);
  INSERT INTO AIResponsesFts(rowid, Question, Answer, Options, Explanation)
  VALUES (new.Id, new.Question, new.Answer, new.Options, new.Explanation);
END;
"""


class DatabaseManager:
    """Thread-local SQLite connection manager with WAL concurrency and write serialization."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self._write_lock = threading.RLock()
        self._holders_lock = threading.Lock()
        self._state_cond = threading.Condition(threading.Lock())
        self._closing = False
        self._active_reads = 0
        self._holders: "weakref.WeakValueDictionary[int, _ThreadConnHolder]" = weakref.WeakValueDictionary()
        self._local = threading.local()
        self._initialized = False
        self.fts5_enabled = False

        with _LIVE_MANAGERS_LOCK:
            _LIVE_MANAGERS.add(self)

        self._initialize_database()

    def _unregister_holder(self, key: int, holder: _ThreadConnHolder) -> None:
        with self._holders_lock:
            existing = self._holders.get(key)
            if existing is holder:
                del self._holders[key]

    def _open_connection(self, *, enable_wal: bool = False) -> sqlite3.Connection:
        conn = sqlite3.connect(
            self.db_path,
            timeout=_CONNECT_TIMEOUT_SECONDS,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={_BUSY_TIMEOUT_MS}")
        if enable_wal:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
        else:
            conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_fts5_trigram(self, conn: sqlite3.Connection) -> bool:
        try:
            existed = bool(
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='AIResponsesFts'"
                ).fetchone()
            )
            conn.executescript(_FTS5_TRIGRAM_SCHEMA_SQL)
            if not existed:
                conn.execute("INSERT INTO AIResponsesFts(AIResponsesFts) VALUES ('rebuild')")
            return True
        except sqlite3.Error as exc:
            _log_cleanup_error("SQLite FTS5 trigram 不可用，已回退 LIKE 检索", exc)
            return False

    def _initialize_database(self) -> None:
        parent = os.path.dirname(self.db_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with self._write_lock:
            holder = self._get_or_create_holder(enable_wal=True)
            conn = holder.conn
            try:
                conn.executescript(_SCHEMA_SQL)

                # Migrate AIResponses.NormQuestion + composite dedup/lookup index
                resp_cols = {row["name"] for row in conn.execute("PRAGMA table_info(AIResponses)").fetchall()}
                if "NormQuestion" not in resp_cols:
                    conn.execute("ALTER TABLE AIResponses ADD COLUMN NormQuestion TEXT NOT NULL DEFAULT ''")
                missing_norm = conn.execute(
                    "SELECT Id, Question FROM AIResponses WHERE NormQuestion = '' OR NormQuestion IS NULL"
                ).fetchall()
                if missing_norm:
                    updates = [
                        (normalize_for_match(r["Question"]), int(r["Id"]))
                        for r in missing_norm
                    ]
                    conn.executemany(
                        "UPDATE AIResponses SET NormQuestion = ? WHERE Id = ?",
                        updates,
                    )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_ai_responses_norm ON AIResponses (NormQuestion, IsPendingCorrection, Id DESC)"
                )

                # Migrate AgentSessions columns + UpdatedAt index
                sess_cols = {row["name"] for row in conn.execute("PRAGMA table_info(AgentSessions)").fetchall()}
                if "Summary" not in sess_cols:
                    conn.execute("ALTER TABLE AgentSessions ADD COLUMN Summary TEXT NOT NULL DEFAULT ''")
                if "SummaryCursor" not in sess_cols:
                    conn.execute("ALTER TABLE AgentSessions ADD COLUMN SummaryCursor INTEGER NOT NULL DEFAULT 0")
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_agent_sessions_updated ON AgentSessions (UpdatedAt DESC)"
                )

                exists = conn.execute("SELECT COUNT(1) FROM Folders WHERE Id = 0").fetchone()[0]
                if not exists:
                    conn.execute("INSERT INTO Folders (Id, Name, ParentId) VALUES (0, '默认文件夹', 0)")
                else:
                    conn.execute("UPDATE Folders SET ParentId = 0 WHERE Id = 0 AND ParentId != 0")

                self.fts5_enabled = self._init_fts5_trigram(conn)
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            self._initialized = True

    def _get_or_create_holder(self, *, enable_wal: bool = False) -> _ThreadConnHolder:
        holder: Optional[_ThreadConnHolder] = getattr(self._local, "holder", None)
        if holder is not None and not holder._closed:
            return holder
        conn = self._open_connection(enable_wal=enable_wal)
        key = threading.get_ident()
        new_holder = _ThreadConnHolder(conn, weakref.ref(self), key)
        with self._holders_lock:
            self._holders[key] = new_holder
        self._local.holder = new_holder
        return new_holder

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        """Acquire the current thread's SQLite connection without blocking on the write lock."""
        depth = getattr(self._local, "read_depth", 0)
        if depth == 0:
            with self._state_cond:
                while self._closing:
                    self._state_cond.wait(timeout=0.05)
                self._active_reads += 1
        self._local.read_depth = depth + 1
        try:
            holder = self._get_or_create_holder()
            yield holder.conn
        finally:
            new_depth = getattr(self._local, "read_depth", 1) - 1
            self._local.read_depth = max(0, new_depth)
            if new_depth <= 0:
                with self._state_cond:
                    self._active_reads = max(0, self._active_reads - 1)
                    if self._active_reads == 0:
                        self._state_cond.notify_all()

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        """Serialize write transactions with SAVEPOINT isolation for nested write() calls."""
        with self._write_lock:
            holder = self._get_or_create_holder()
            conn = holder.conn
            depth = holder.tx_depth
            outermost = depth == 0
            savepoint_name = f"sp_write_{depth}"
            holder.tx_depth = depth + 1
            if outermost:
                if not conn.in_transaction:
                    conn.execute("BEGIN")
            else:
                conn.execute(f"SAVEPOINT {savepoint_name}")
            try:
                yield conn
                if outermost:
                    conn.commit()
                else:
                    conn.execute(f"RELEASE SAVEPOINT {savepoint_name}")
            except Exception:
                if outermost:
                    conn.rollback()
                else:
                    try:
                        conn.execute(f"ROLLBACK TO SAVEPOINT {savepoint_name}")
                        conn.execute(f"RELEASE SAVEPOINT {savepoint_name}")
                    except sqlite3.Error as sp_exc:
                        _log_cleanup_error("回滚嵌套 SQLite SAVEPOINT 失败", sp_exc)
                raise
            finally:
                holder.tx_depth -= 1

    def close(self, *, timeout: float = _CLOSE_READ_WAIT_TIMEOUT_SECONDS) -> None:
        """Close all open thread-local SQLite connections cleanly after waiting for in-flight reads."""
        with self._write_lock:
            own_read = 1 if getattr(self._local, "read_depth", 0) > 0 else 0
            with self._state_cond:
                self._closing = True
                deadline = time.monotonic() + max(0.0, float(timeout))
                while self._active_reads > own_read:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        _log_cleanup_error(
                            "关闭 SQLite 连接前等待在途读操作超时",
                            TimeoutError(f"active_reads={self._active_reads}"),
                        )
                        break
                    self._state_cond.wait(timeout=remaining)
            try:
                with self._holders_lock:
                    holders = list(self._holders.values())
                    self._holders.clear()
                for holder in holders:
                    holder.close()
                with self._state_cond:
                    if self._active_reads == 0:
                        self._local = threading.local()
                    else:
                        self._local.holder = None
            finally:
                with self._state_cond:
                    self._closing = False
                    self._state_cond.notify_all()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception as exc:
            _log_cleanup_error("析构关闭 SQLite 连接管理器失败", exc)


class BaseRepo:
    """Base class for domain-specific SQLite repositories."""

    def __init__(self, db: DatabaseManager) -> None:
        self._db = db

    def _read(self):
        return self._db.read()

    def _write(self):
        return self._db.write()
