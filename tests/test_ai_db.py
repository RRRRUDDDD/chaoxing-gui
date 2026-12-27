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


if __name__ == "__main__":
    unittest.main()
