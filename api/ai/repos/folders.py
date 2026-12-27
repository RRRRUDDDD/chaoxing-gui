"""Folder repository for AI question bank."""
from __future__ import annotations

from typing import Any, Dict, List

from api.ai.forgetting import utc_now_iso
from api.ai.repos.base import BaseRepo


class FolderRepo(BaseRepo):
    def list_folders(self) -> List[Dict[str, Any]]:
        with self._read() as conn:
            rows = conn.execute(
                """
                SELECT f.Id, f.Name, f.ParentId, f.CreateTime,
                       (SELECT COUNT(1) FROM AIResponses q WHERE q.FolderId = f.Id) AS QuestionCount
                FROM Folders f
                ORDER BY CASE WHEN f.Id = 0 THEN 0 ELSE 1 END, f.Id ASC
                """
            ).fetchall()
            return [
                {
                    "id": int(r["Id"]),
                    "name": r["Name"],
                    "parentId": int(r["ParentId"] or 0),
                    "createTime": r["CreateTime"],
                    "questionCount": int(r["QuestionCount"] or 0),
                }
                for r in rows
            ]

    def create_folder(self, name: str, parent_id: int = 0) -> Dict[str, Any]:
        cleaned = str(name or "").strip()
        if not cleaned:
            raise ValueError("文件夹名称不能为空")
        pid = max(0, int(parent_id or 0))
        with self._write() as conn:
            if pid != 0:
                exists = conn.execute("SELECT 1 FROM Folders WHERE Id = ?", (pid,)).fetchone()
                if not exists:
                    pid = 0
            cur = conn.execute(
                "INSERT INTO Folders (Name, ParentId, CreateTime) VALUES (?, ?, ?)",
                (cleaned, pid, utc_now_iso()),
            )
            fid = int(cur.lastrowid)
            return {"id": fid, "name": cleaned, "parentId": pid, "questionCount": 0}

    def rename_folder(self, folder_id: int, name: str) -> Dict[str, Any]:
        fid = int(folder_id)
        if fid == 0:
            raise ValueError("默认文件夹不可重命名")
        cleaned = str(name or "").strip()
        if not cleaned:
            raise ValueError("文件夹名称不能为空")
        with self._write() as conn:
            row = conn.execute("SELECT ParentId FROM Folders WHERE Id = ?", (fid,)).fetchone()
            if not row:
                raise ValueError("文件夹不存在")
            conn.execute("UPDATE Folders SET Name = ? WHERE Id = ?", (cleaned, fid))
            conn.execute("UPDATE AIResponses SET FolderName = ? WHERE FolderId = ?", (cleaned, fid))
            return {"id": fid, "name": cleaned, "parentId": int(row["ParentId"] or 0)}

    def move_folder(self, folder_id: int, target_parent_id: int) -> None:
        fid = int(folder_id)
        target = max(0, int(target_parent_id or 0))
        if fid == 0:
            raise ValueError("默认文件夹不可移动")
        if fid == target:
            raise ValueError("不能移动到自身")
        with self._write() as conn:
            all_rows = conn.execute("SELECT Id, ParentId FROM Folders").fetchall()
            parents = {int(r["Id"]): int(r["ParentId"] or 0) for r in all_rows}
            if fid not in parents:
                raise ValueError("文件夹不存在")
            if target != 0 and target not in parents:
                raise ValueError("目标父文件夹不存在")
            # Cycle detection
            cursor = target
            visited = {fid}
            while cursor != 0:
                if cursor in visited:
                    raise ValueError("不能将文件夹移动到其子文件夹下")
                visited.add(cursor)
                cursor = parents.get(cursor, 0)
            conn.execute("UPDATE Folders SET ParentId = ? WHERE Id = ?", (target, fid))

    def delete_folder(self, folder_id: int, *, delete_questions: bool = False) -> None:
        fid = int(folder_id)
        if fid == 0:
            raise ValueError("默认文件夹不可删除")
        with self._write() as conn:
            all_rows = conn.execute("SELECT Id, ParentId FROM Folders").fetchall()
            children_map: Dict[int, List[int]] = {}
            for r in all_rows:
                children_map.setdefault(int(r["ParentId"] or 0), []).append(int(r["Id"]))
            to_delete: List[int] = []
            stack = [fid]
            seen = set()
            while stack:
                cur = stack.pop()
                if cur in seen or cur == 0:
                    continue
                seen.add(cur)
                to_delete.append(cur)
                for child in children_map.get(cur, []):
                    if child not in seen:
                        stack.append(child)
            if not to_delete:
                return
            placeholders = ",".join("?" for _ in to_delete)
            if delete_questions:
                conn.execute(
                    f"""
                    DELETE FROM QuestionKnowledgeNodes
                    WHERE QuestionId IN (SELECT Id FROM AIResponses WHERE FolderId IN ({placeholders}))
                    """,
                    to_delete,
                )
                conn.execute(
                    f"""
                    DELETE FROM QuestionPracticeHistory
                    WHERE QuestionId IN (SELECT Id FROM AIResponses WHERE FolderId IN ({placeholders}))
                    """,
                    to_delete,
                )
                conn.execute(f"DELETE FROM AIResponses WHERE FolderId IN ({placeholders})", to_delete)
            else:
                conn.execute(
                    f"UPDATE AIResponses SET FolderId = 0, FolderName = '默认文件夹' WHERE FolderId IN ({placeholders})",
                    to_delete,
                )
            conn.execute(f"DELETE FROM Folders WHERE Id IN ({placeholders})", to_delete)

    def clear_folder(self, folder_id: int) -> int:
        fid = int(folder_id)
        with self._write() as conn:
            conn.execute(
                "DELETE FROM QuestionKnowledgeNodes WHERE QuestionId IN (SELECT Id FROM AIResponses WHERE FolderId = ?)",
                (fid,),
            )
            conn.execute(
                "DELETE FROM QuestionPracticeHistory WHERE QuestionId IN (SELECT Id FROM AIResponses WHERE FolderId = ?)",
                (fid,),
            )
            cur = conn.execute("DELETE FROM AIResponses WHERE FolderId = ?", (fid,))
            return int(cur.rowcount or 0)
