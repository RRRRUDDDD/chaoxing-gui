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


if __name__ == "__main__":
    unittest.main()
