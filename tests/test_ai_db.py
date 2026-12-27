"""Tests for AIDB thread-local WAL connection pooling, concurrency, and Windows handle cleanup."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import gc
import os
import tempfile
import threading
import unittest

from api.ai.db import AIDB


class TestAIDBConnectionManagement(unittest.TestCase):
    def test_wal_pragmas_and_thread_local_connection_reuse(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "ai.db")
            with AIDB(db_path) as db:
                with db._manager.read() as c1:
                    conn_id_1 = id(c1)
                    journal = c1.execute("PRAGMA journal_mode").fetchone()[0]
                    fk = c1.execute("PRAGMA foreign_keys").fetchone()[0]
                    busy = c1.execute("PRAGMA busy_timeout").fetchone()[0]
                with db._manager.read() as c2:
                    conn_id_2 = id(c2)
                with db._manager.write() as c3:
                    conn_id_3 = id(c3)

                self.assertEqual(str(journal).lower(), "wal")
                self.assertEqual(int(fk), 1)
                self.assertGreaterEqual(int(busy), 15000)
                self.assertEqual(conn_id_1, conn_id_2)
                self.assertEqual(conn_id_1, conn_id_3)

                worker_conn_ids = []

                def worker():
                    with db._manager.read() as wc:
                        worker_conn_ids.append(id(wc))

                t = threading.Thread(target=worker)
                t.start()
                t.join(timeout=5.0)
                self.assertEqual(len(worker_conn_ids), 1)
                self.assertNotEqual(worker_conn_ids[0], conn_id_1)

            # Exiting `with AIDB(...)` must release all file handles cleanly on Windows
            self.assertTrue(os.path.exists(db_path))

    def test_concurrent_reads_and_writes_and_clean_windows_cleanup(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "concurrent.db")
            with AIDB(db_path) as db:
                db.save_question({"question": "初始题目", "answer": "初始答案"})

                def writer(idx: int) -> int:
                    saved = db.save_question({"question": f"并发题目 {idx}", "answer": f"答案 {idx}"})
                    return saved["id"]

                def reader(_idx: int) -> int:
                    res = db.list_questions(page=1, page_size=50)
                    return res["total"]

                with ThreadPoolExecutor(max_workers=6) as pool:
                    write_futs = [pool.submit(writer, i) for i in range(12)]
                    read_futs = [pool.submit(reader, i) for i in range(24)]
                    written_ids = [f.result(timeout=10.0) for f in write_futs]
                    read_counts = [f.result(timeout=10.0) for f in read_futs]

                self.assertEqual(len(set(written_ids)), 12)
                self.assertTrue(all(c >= 1 for c in read_counts))
                self.assertEqual(db.list_questions(page=1, page_size=50)["total"], 13)

                # Verify reads do not block on the write lock
                read_done = threading.Event()
                read_total = []
                with db._manager._write_lock:
                    def concurrent_reader():
                        read_total.append(db.list_questions(page=1, page_size=10)["total"])
                        read_done.set()

                    rt = threading.Thread(target=concurrent_reader)
                    rt.start()
                    self.assertTrue(read_done.wait(timeout=3.0), "Read blocked while write lock was held")
                    rt.join(timeout=3.0)
                self.assertEqual(read_total, [13])

    def test_worker_thread_exit_releases_holder(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "leak.db")) as db:
                def touch():
                    db.list_folders()

                threads = [threading.Thread(target=touch) for _ in range(4)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=5.0)
                gc.collect()
                # Only the main thread's connection (from init) should remain registered
                self.assertLessEqual(len(db._manager._holders), 1)

    def test_reopen_after_close_works(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db = AIDB(os.path.join(tmpdir, "reopen.db"))
            try:
                db.save_question({"question": "关闭前题目", "answer": "A"})
                db.close()
                self.assertEqual(len(db._manager._holders), 0)
                res = db.list_questions()
                self.assertEqual(res["total"], 1)
            finally:
                db.close()

    def test_agent_session_summary_120_cap_migration_and_delete_message(self):
        import sqlite3

        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "legacy_sessions.db")
            # Simulate a pre-Phase-4 database lacking the Summary column on AgentSessions
            raw = sqlite3.connect(db_path)
            raw.execute(
                """
                CREATE TABLE AgentSessions (
                  Id TEXT PRIMARY KEY,
                  Title TEXT NOT NULL,
                  MessagesJson TEXT NOT NULL DEFAULT '[]',
                  UpdatedAt TEXT NOT NULL,
                  CreateTime TEXT NOT NULL
                )
                """
            )
            raw.execute(
                "INSERT INTO AgentSessions (Id, Title, MessagesJson, UpdatedAt, CreateTime) VALUES (?, ?, '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                ("legacy-1", "旧会话"),
            )
            raw.commit()
            raw.close()

            with AIDB(db_path) as db:
                migrated = db.get_agent_session("legacy-1")
                self.assertIsNotNone(migrated)
                self.assertEqual(migrated["summary"], "")

                # Verify 120-message retention cap (raised from 60)
                many_msgs = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"msg-{i}"} for i in range(130)]
                updated = db.update_agent_session("legacy-1", many_msgs, summary="已掌握微积分基础")
                self.assertEqual(len(updated["messages"]), 120)
                self.assertEqual(updated["messages"][0]["content"], "msg-10")
                self.assertEqual(updated["summary"], "已掌握微积分基础")

                # Verify deleting a user turn removes the user+assistant Q&A pair
                s2 = db.create_agent_session("双轮对话")
                db.update_agent_session(
                    s2["id"],
                    [
                        {"role": "user", "content": "第一问"},
                        {"role": "assistant", "content": "第一答"},
                        {"role": "user", "content": "第二问"},
                        {"role": "assistant", "content": "第二答"},
                    ],
                )
                after_del = db.delete_agent_message(s2["id"], 0)
                self.assertEqual([m["content"] for m in after_del["messages"]], ["第二问", "第二答"])

                # Clearing session resets both messages and summary
                cleared = db.clear_agent_session("legacy-1")
                self.assertEqual(cleared["messages"], [])
                self.assertEqual(cleared["summary"], "")

    def test_close_waits_for_inflight_read_and_avoids_closed_db_error(self):
        import time

        with tempfile.TemporaryDirectory() as tmpdir:
            db = AIDB(os.path.join(tmpdir, "inflight_read.db"))
            try:
                db.save_question({"question": "在途读取测试", "answer": "42"})
                entered_read = threading.Event()
                read_errors = []
                read_counts = []

                def slow_reader():
                    try:
                        with db._manager.read() as conn:
                            entered_read.set()
                            time.sleep(0.12)
                            # Nested read on the same thread must not deadlock with close().
                            with db._manager.read() as inner_conn:
                                row = inner_conn.execute("SELECT COUNT(1) FROM AIResponses").fetchone()
                                read_counts.append(int(row[0]))
                            row2 = conn.execute("SELECT COUNT(1) FROM AIResponses").fetchone()
                            read_counts.append(int(row2[0]))
                    except Exception as exc:
                        read_errors.append(exc)

                t = threading.Thread(target=slow_reader)
                t.start()
                self.assertTrue(entered_read.wait(timeout=3.0))

                started = time.monotonic()
                db.close()
                elapsed = time.monotonic() - started
                t.join(timeout=3.0)

                self.assertEqual(read_errors, [])
                self.assertEqual(read_counts, [1, 1])
                self.assertGreaterEqual(elapsed, 0.08)
                self.assertEqual(len(db._manager._holders), 0)
            finally:
                db.close()

    def test_concurrent_read_and_close_stress_never_raises_closed_database(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db = AIDB(os.path.join(tmpdir, "stress_close.db"))
            try:
                for i in range(5):
                    db.save_question({"question": f"压力题目 {i}", "answer": f"答案 {i}"})

                stop_flag = threading.Event()
                errors = []
                completed_reads = [0]
                count_lock = threading.Lock()

                def reader_loop():
                    while not stop_flag.is_set():
                        try:
                            res = db.list_questions(page=1, page_size=10)
                            if res["total"] != 5:
                                errors.append(AssertionError(f"unexpected total: {res['total']}"))
                                return
                            with count_lock:
                                completed_reads[0] += 1
                        except Exception as exc:
                            errors.append(exc)
                            return

                readers = [threading.Thread(target=reader_loop) for _ in range(6)]
                for t in readers:
                    t.start()

                for _ in range(25):
                    db.close()

                stop_flag.set()
                for t in readers:
                    t.join(timeout=5.0)

                self.assertEqual(errors, [], f"concurrent read+close errors: {errors!r}")
                self.assertGreater(completed_reads[0], 0)
            finally:
                db.close()

    def test_norm_question_migration_dedup_fts5_and_pragmas(self):
        import sqlite3

        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "legacy_norm.db")
            # Seed a legacy database without NormQuestion column or FTS5 table
            raw = sqlite3.connect(db_path)
            raw.execute(
                """
                CREATE TABLE AIResponses (
                  Id INTEGER PRIMARY KEY AUTOINCREMENT,
                  Question TEXT NOT NULL,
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
                )
                """
            )
            raw.execute(
                "INSERT INTO AIResponses (Question, Options, QuestionType, Answer) VALUES (?, ?, ?, ?)",
                ("1. 高等数学微积分极限的定义是什么？", "A. ε-δ定义\nB. 泰勒展开", "single", "ε-δ定义"),
            )
            raw.commit()
            raw.close()

            with AIDB(db_path) as db:
                with db._manager.read() as conn:
                    sync_val = int(conn.execute("PRAGMA synchronous").fetchone()[0])
                    self.assertEqual(sync_val, 1)  # NORMAL = 1
                    idx_names = {
                        r["name"]
                        for r in conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
                    }
                    self.assertIn("idx_ai_responses_norm", idx_names)
                    self.assertIn("idx_agent_sessions_updated", idx_names)
                    row = conn.execute("SELECT NormQuestion FROM AIResponses WHERE Id = 1").fetchone()
                    self.assertIn("高等数学微积分极限的定义是什么", row["NormQuestion"])

                # Exact normalized match works despite punctuation/prefix differences
                hit = db.find_exact_local_match("高等数学微积分极限的定义是什么", "A. ε-δ定义\nB. 泰勒展开", "single")
                self.assertIsNotNone(hit)
                self.assertEqual(hit["id"], 1)

                # Unified dedup: save_question updates existing normalized duplicate instead of inserting a copy
                saved_dup = db.save_question(
                    {
                        "question": "高等数学微积分极限的定义是什么?",
                        "options": "A. ε-δ定义\nB. 泰勒展开",
                        "questionType": "single",
                        "answer": "ε-δ语言定义",
                    }
                )
                self.assertEqual(saved_dup["id"], 1)
                self.assertEqual(db.list_questions()["total"], 1)

                # FTS5 trigram search + similar recall + fallback when fts5_enabled=False
                self.assertTrue(db._manager.fts5_enabled)
                res_fts = db.list_questions(keyword="微积分极限")
                self.assertEqual(res_fts["total"], 1)
                sim = db.find_similar_candidates("高等数学微积分极限定义是啥？", min_ratio=0.4)
                self.assertEqual(len(sim), 1)
                self.assertEqual(sim[0]["id"], 1)

                # Graceful fallback when FTS5 is disabled
                db._manager.fts5_enabled = False
                res_like = db.list_questions(keyword="微积分极限")
                self.assertEqual(res_like["total"], 1)

    def test_nested_write_savepoint_rollback_isolates_inner_failure(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "savepoint.db")) as db:
                with db._manager.write() as conn:
                    conn.execute("INSERT INTO Folders (Name, ParentId) VALUES ('外层目录', 0)")
                    try:
                        with db._manager.write() as inner_conn:
                            inner_conn.execute("INSERT INTO Folders (Name, ParentId) VALUES ('内层回滚目录', 0)")
                            raise RuntimeError("inner boom")
                    except RuntimeError:
                        pass
                names = [f["name"] for f in db.list_folders()]
                self.assertIn("外层目录", names)
                self.assertNotIn("内层回滚目录", names)

    def test_folder_delete_and_clear_cascade_clean_orphans(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "cascade.db")) as db:
                f1 = db.create_folder("待删除目录")
                f2 = db.create_folder("待清空目录")
                subj = db.save_subject(name="测试学科")
                node = db.save_graph_node({"subjectId": subj["id"], "name": "知识点A"})

                q1 = db.save_question({"question": "目录一题目", "answer": "A", "folderId": f1["id"]})
                q2 = db.save_question({"question": "目录二题目", "answer": "B", "folderId": f2["id"]})
                db.link_question_node(q1["id"], node["id"])
                db.link_question_node(q2["id"], node["id"])
                db.record_practice(question_id=q1["id"], user_answer="A", is_correct=True)
                db.record_practice(question_id=q2["id"], user_answer="X", is_correct=False)

                db.delete_folder(f1["id"], delete_questions=True)
                with db._manager.read() as conn:
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM QuestionKnowledgeNodes WHERE QuestionId = ?", (q1["id"],)).fetchone()[0],
                        0,
                    )
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM QuestionPracticeHistory WHERE QuestionId = ?", (q1["id"],)).fetchone()[0],
                        0,
                    )

                cleared = db.clear_folder(f2["id"])
                self.assertEqual(cleared, 1)
                with db._manager.read() as conn:
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM QuestionKnowledgeNodes WHERE QuestionId = ?", (q2["id"],)).fetchone()[0],
                        0,
                    )
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM QuestionPracticeHistory WHERE QuestionId = ?", (q2["id"],)).fetchone()[0],
                        0,
                    )

    def test_single_tx_bulk_import_due_nodes_metadata_sessions_and_missing_row_guards(self):
        import json

        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "perf.db")) as db:
                # 1) Single-transaction bulk import with intra-batch & existing dedup
                db.save_question({"question": "重复题", "answer": "旧答案"})
                payload = json.dumps(
                    [
                        {"question": "重复题", "answer": "新答案"},
                        {"question": "新题一", "answer": "答案一"},
                        {"question": "新题一", "answer": "答案一修订"},
                        {"question": "新题二", "answer": "答案二"},
                    ],
                    ensure_ascii=False,
                )
                imp = db.import_questions(fmt="json", content=payload, folder_id=0)
                self.assertEqual(imp["imported"], 4)
                self.assertEqual(db.list_questions()["total"], 3)
                self.assertEqual(db.find_exact_local_match("重复题")["answer"], "新答案")
                self.assertEqual(db.find_exact_local_match("新题一")["answer"], "答案一修订")

                # 2) Aggregated LEFT JOIN practice candidates + merged get_stats
                q_new = db.find_exact_local_match("新题二")
                db.record_practice(question_id=q_new["id"], user_answer="错", is_correct=False)
                wrong_cands = db.list_practice_candidates(mode="wrong", limit=10)
                self.assertEqual(len(wrong_cands), 1)
                self.assertEqual(wrong_cands[0]["wrongCount"], 1)
                self.assertEqual(wrong_cands[0]["practiceCount"], 1)
                stats = db.get_stats()
                self.assertEqual(stats["totalQuestions"], 3)

                # 3) Single-SQL list_due_nodes + missing-row ValueError guards on save_subject/save_graph_node
                subj = db.save_subject(name="算法")
                node = db.save_graph_node({"subjectId": subj["id"], "name": "动态规划"})
                db.link_question_node(q_new["id"], node["id"])
                due = db.list_due_nodes(subject_limit=12, limit=15)
                self.assertEqual(len(due), 1)
                self.assertEqual(due[0]["nodeId"], node["id"])
                self.assertEqual(due[0]["questionCount"], 1)

                with self.assertRaises(ValueError):
                    db.save_subject(name="不存在", subject_id=999999)
                with self.assertRaises(ValueError):
                    db.save_graph_node({"id": 999999, "subjectId": subj["id"], "name": "不存在节点"})

                # 4) Metadata-only list_agent_sessions omits MessagesJson while include_messages=True returns messages
                sess = db.create_agent_session("轻量列表测试")
                db.update_agent_session(
                    sess["id"],
                    [
                        {"role": "user", "content": "问题1"},
                        {"role": "assistant", "content": "回答1"},
                    ],
                )
                meta_list = db.list_agent_sessions()
                self.assertEqual(len(meta_list), 1)
                self.assertNotIn("messages", meta_list[0])
                self.assertEqual(meta_list[0]["messageCount"], 2)

                full_list = db.list_agent_sessions(include_messages=True)
                self.assertEqual(len(full_list[0]["messages"]), 2)

    def test_chunked_in_queries_exceeding_500_ids_for_move_delete_and_subject_delete(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "chunked_in.db")) as db:
                # 1) Insert 1,100 questions (> 999 SQLite legacy variable limit & > 2x 500 chunk size)
                folder = db.create_folder("大批量目录")
                now_ts = "2026-01-01T00:00:00Z"
                with db._manager.write() as conn:
                    conn.executemany(
                        """
                        INSERT INTO AIResponses (
                          Question, NormQuestion, Answer, CreateTime, FolderId, FolderName
                        ) VALUES (?, ?, ?, ?, 0, '默认文件夹')
                        """,
                        [(f"大批量题目 {i}", f"大批量题目{i}", f"答案 {i}", now_ts) for i in range(1100)],
                    )
                    q_ids = [int(r["Id"]) for r in conn.execute("SELECT Id FROM AIResponses ORDER BY Id ASC").fetchall()]
                self.assertEqual(len(q_ids), 1100)

                moved = db.move_questions(q_ids, folder["id"])
                self.assertEqual(moved, 1100)
                self.assertEqual(db.list_questions(folder_id=folder["id"], page_size=10)["total"], 1100)

                # 2) Subject with 1,050 graph nodes linked to a question -> delete_subject chunks IN (...)
                subj = db.save_subject(name="超大知识图谱学科")
                with db._manager.write() as conn:
                    conn.executemany(
                        """
                        INSERT INTO StudyGraphNodes (SubjectId, NodeKey, Name, Summary, Mastery, SortOrder, ForgettingStage)
                        VALUES (?, ?, ?, '', 0, ?, 0)
                        """,
                        [(subj["id"], f"k_{i}", f"知识点 {i}", i) for i in range(1050)],
                    )
                    n_ids = [
                        int(r["Id"])
                        for r in conn.execute("SELECT Id FROM StudyGraphNodes WHERE SubjectId = ?", (subj["id"],)).fetchall()
                    ]
                    conn.executemany(
                        "INSERT INTO QuestionKnowledgeNodes (QuestionId, NodeId) VALUES (?, ?)",
                        [(q_ids[0], nid) for nid in n_ids],
                    )
                self.assertEqual(len(n_ids), 1050)
                db.delete_subject(subj["id"])
                with db._manager.read() as conn:
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM QuestionKnowledgeNodes WHERE QuestionId = ?", (q_ids[0],)).fetchone()[0],
                        0,
                    )
                    self.assertEqual(
                        conn.execute("SELECT COUNT(1) FROM StudyGraphNodes WHERE SubjectId = ?", (subj["id"],)).fetchone()[0],
                        0,
                    )

                # 3) delete_questions chunks 1,100 IDs cleanly
                deleted = db.delete_questions(q_ids)
                self.assertEqual(deleted, 1100)
                self.assertEqual(db.list_questions()["total"], 0)


if __name__ == "__main__":
    unittest.main()
