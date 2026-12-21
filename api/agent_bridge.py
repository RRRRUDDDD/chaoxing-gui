# -*- coding: utf-8 -*-
"""
AI Agent 进程内超星业务桥接器

为 AI Agent 工具调用提供课程查询、任务启动/恢复/停止、关机取消及 Web 设置读写能力，
任务启动与恢复直接复用 `api/web_tasks.py` 服务层。
"""
from api import web_tasks
from api.exceptions import LoginError


class ChaoxingAgentBridge:
    """In-process bridge letting AI Agent inspect and control Chaoxing courses & tasks."""

    def __init__(
        self,
        *,
        get_task_store,
        get_data_dir,
        get_login_client,
        get_load_web_config,
        get_save_web_config,
        config_lock,
        get_launch_study,
        get_launch_tool,
        get_shutdown_manager,
    ):
        self._get_task_store = get_task_store
        self._get_data_dir = get_data_dir
        self._get_login_client = get_login_client
        self._get_load_web_config = get_load_web_config
        self._get_save_web_config = get_save_web_config
        self._config_lock = config_lock
        self._get_launch_study = get_launch_study
        self._get_launch_tool = get_launch_tool
        self._get_shutdown_manager = get_shutdown_manager

    def _logged_in_client(self, creds):
        username, password, use_cookies = web_tasks.parse_credentials(creds)
        return username, password, use_cookies

    def list_courses(self, creds):
        username, password, use_cookies = self._logged_in_client(creds)
        with self._get_login_client()(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result.get("status"):
                raise LoginError(result.get("msg", "学习通登录失败，请重新登录"))
            return chaoxing.get_course_list()

    def get_course_chapters(self, creds, course_id, course_obj=None):
        username, password, use_cookies = self._logged_in_client(creds)
        with self._get_login_client()(username, password) as chaoxing:
            result = chaoxing.login(login_with_cookies=use_cookies)
            if not result.get("status"):
                raise LoginError(result.get("msg", "学习通登录失败，请重新登录"))
            course = course_obj
            if not isinstance(course, dict) or not course.get("clazzId"):
                courses = chaoxing.get_course_list()
                course = next((c for c in courses if str(c.get("courseId")) == str(course_id)), None)
            if not course:
                raise ValueError(f"未找到课程 ID: {course_id}")
            point_list = chaoxing.get_course_point(course["courseId"], course["clazzId"], course["cpi"])
            points = point_list.get("points") if isinstance(point_list, dict) else []
            total = len(points)
            completed = sum(1 for p in points if p.get("has_finished"))
            total_jobs = sum(web_tasks.job_count(p) for p in points)
            pending_list = [
                {
                    "id": str(p.get("id", "")),
                    "title": str(p.get("title") or ""),
                    "jobCount": web_tasks.job_count(p),
                }
                for p in points
                if not p.get("has_finished")
            ]
            pending_jobs = sum(item["jobCount"] for item in pending_list)
            return {
                "totalChapters": total,
                "completedChapters": completed,
                "pendingChapters": len(pending_list),
                "completionRate": round((completed / total) * 100, 1) if total > 0 else 100.0,
                "totalJobs": total_jobs,
                "pendingJobs": pending_jobs,
                "pendingSample": pending_list[:25],
            }

    def start_study(
        self,
        creds,
        *,
        course_ids,
        speed=None,
        jobs=None,
        notopen_action=None,
        shutdown_on_complete=False,
        include_homework=None,
        force_video_time=None,
    ):
        saved = self._get_load_web_config()().get("settings")
        defaults = saved if isinstance(saved, dict) else {}
        payload = {
            "username": creds["username"],
            "password": creds.get("password", ""),
            "use_cookies": bool(creds.get("use_cookies", True)),
            "course_list": list(course_ids),
            "speed": defaults.get("speed", 1.0) if speed is None else speed,
            "jobs": defaults.get("jobs", 1) if jobs is None else jobs,
            "notopen_action": defaults.get("notopen_action", "retry") if notopen_action is None else notopen_action,
            "tiku_config": defaults.get("tiku_config") if isinstance(defaults.get("tiku_config"), dict) else {},
            "notification_config": defaults.get("notification_config") if isinstance(defaults.get("notification_config"), dict) else {},
            "shutdown_on_complete": bool(shutdown_on_complete),
            "include_homework": bool(defaults.get("include_homework", False)) if include_homework is None else bool(include_homework),
            "force_video_time": bool(defaults.get("force_video_time", False)) if force_video_time is None else bool(force_video_time),
        }
        common_config, configs = web_tasks.build_study_config(payload)
        try:
            task_id = web_tasks.start_study_task(
                self._get_task_store(),
                common_config,
                configs,
                launch_study=self._get_launch_study(),
            )
        except web_tasks.TaskLaunchError as exc:
            raise exc.cause
        return {
            "task_id": task_id,
            "speed": common_config["speed"],
            "jobs": common_config["jobs"],
            "notopen_action": common_config["notopen_action"],
            "include_homework": bool(common_config.get("include_homework", False)),
            "force_video_time": bool(common_config.get("force_video_time", False)),
        }

    def start_course_tool(
        self,
        creds,
        *,
        task_type,
        course_ids,
        tool_options,
        shutdown_on_complete=False,
        tiku_config=None,
    ):
        opts = dict(tool_options or {})
        payload = {
            "username": creds["username"],
            "password": creds.get("password", ""),
            "use_cookies": bool(creds.get("use_cookies", True)),
            "task_type": task_type,
            "course_list": list(course_ids or []),
            "tool_options": opts,
            "shutdown_on_complete": bool(shutdown_on_complete),
        }
        if isinstance(tiku_config, dict) and tiku_config:
            payload["tiku_config"] = dict(tiku_config)
        config = web_tasks.build_tool_config(payload, load_web_config_fn=self._get_load_web_config())
        load_catalog = bool(opts.get("source_task_id"))
        try:
            task_id = web_tasks.start_course_tool_task(
                self._get_task_store(),
                config,
                launch_tool=self._get_launch_tool(),
                load_catalog=load_catalog,
            )
        except web_tasks.TaskLaunchError as exc:
            raise exc.cause
        return {"task_id": task_id, "task_type": config["task_type"]}

    def get_task_resources(self, username, task_id=None, limit=30):
        store = self._get_task_store()
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            raise ValueError("未找到对应的资源或作业扫描任务")
        status = store.get_status(resolved) or {}
        details = store.get_details(resolved) or {}
        tool = details.get("tool") if isinstance(details.get("tool"), dict) else {}
        raw_resources = tool.get("resources") if isinstance(tool.get("resources"), list) else []
        cap = max(1, min(100, int(limit or 30)))
        slim = []
        for item in raw_resources[:cap]:
            if not isinstance(item, dict):
                continue
            entry = {
                "id": str(item.get("id") or ""),
                "courseId": str(item.get("course_id") or ""),
                "courseTitle": str(item.get("course_title") or ""),
                "title": str(item.get("title") or item.get("name") or ""),
            }
            if item.get("chapter_title"):
                entry["chapterTitle"] = str(item["chapter_title"])
            if item.get("kind"):
                entry["kind"] = str(item["kind"])
            if item.get("status") is not None:
                entry["status"] = str(item["status"])
            if item.get("deadline") is not None:
                entry["deadline"] = str(item["deadline"])
            if item.get("duration") is not None:
                entry["duration"] = item["duration"]
            for flag in ("doable", "watchable", "readable", "downloadable", "expired", "submitted", "not_started"):
                if flag in item:
                    entry[flag] = bool(item[flag])
            slim.append(entry)
        return {
            "taskId": resolved,
            "taskType": status.get("task_type") or "study",
            "taskStatus": status.get("status") or "unknown",
            "purpose": tool.get("purpose") or "",
            "totalCount": len(raw_resources),
            "resources": slim,
        }

    def _resolve_task_id(self, username, task_id=None):
        store = self._get_task_store()
        if task_id and store.belongs_to(task_id, username):
            return task_id
        active = store.get_active_task_id(username)
        if active:
            return active
        recent = store.list_account_tasks(username, limit=1)
        if recent:
            return recent[0]["task_id"]
        return None

    def get_task_status(self, username, task_id=None, log_limit=15):
        store = self._get_task_store()
        recent_raw = store.list_account_tasks(username, limit=5) or []
        recent_tasks = [
            {
                "taskId": item.get("task_id"),
                "status": item.get("status"),
                "taskType": item.get("task_type") or "study",
            }
            for item in recent_raw
        ]
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            return {"hasTask": False, "recentTasks": recent_tasks}
        status = store.get_status(resolved)
        details = store.get_details(resolved)
        logs_res = store.read_logs(resolved, 0)
        recent_logs = [
            {"level": entry.get("level"), "message": entry.get("message")}
            for entry in (logs_res.get("data") or [])[-log_limit:]
        ]
        courses_summary = [
            {
                "id": c.get("id"),
                "title": c.get("title"),
                "status": c.get("status"),
                "chaptersTotal": len(c.get("chapters") or []),
                "chaptersFinished": sum(1 for ch in (c.get("chapters") or []) if ch.get("has_finished")),
                "error": c.get("error"),
            }
            for c in (details.get("courses") or [])[:20]
        ]
        active_jobs = list((details.get("active_jobs") or {}).values())[:8]
        return {
            "hasTask": True,
            "taskId": resolved,
            "status": status,
            "courses": courses_summary,
            "activeJobs": active_jobs,
            "recentLogs": recent_logs,
            "recentTasks": recent_tasks,
        }

    def resume_task(self, creds, task_id=None):
        username, password, use_cookies = self._logged_in_client(creds)
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            raise ValueError("当前没有可恢复的任务记录")
        return web_tasks.resume_study_task(
            self._get_task_store(),
            resolved,
            username,
            password,
            use_cookies,
            data_dir_path=self._get_data_dir(),
            login_client_factory=self._get_login_client(),
            load_web_config_fn=self._get_load_web_config(),
            launch_study=self._get_launch_study(),
            launch_tool=self._get_launch_tool(),
            require_saved=True,
        )

    def stop_task(self, username, task_id=None):
        store = self._get_task_store()
        resolved = task_id if (task_id and store.belongs_to(task_id, username)) else store.get_active_task_id(username)
        if not resolved:
            raise ValueError("当前没有正在运行的学习通任务")
        state = store.request_cancel(resolved, username)
        return {"task_id": resolved, "state": state}

    def cancel_shutdown(self, username, task_id=None):
        resolved = self._resolve_task_id(username, task_id)
        if not resolved:
            raise ValueError("当前没有可取消关机的任务")
        result = self._get_shutdown_manager().cancel_for_task(self._get_task_store(), resolved, username)
        return {"task_id": resolved, **result}

    def get_web_settings(self, username=None):
        data = self._get_load_web_config()()
        settings = data.get("settings") if isinstance(data.get("settings"), dict) else {}
        selected = []
        if username:
            by_acc = data.get("selectedCoursesByAccount")
            if isinstance(by_acc, dict) and isinstance(by_acc.get(username), list):
                selected = list(by_acc[username])
        return {
            "speed": settings.get("speed", 1.0),
            "jobs": settings.get("jobs", 1),
            "notopen_action": settings.get("notopen_action", "retry"),
            "shutdown_on_complete": bool(settings.get("shutdown_on_complete", False)),
            "include_homework": bool(settings.get("include_homework", False)),
            "force_video_time": bool(settings.get("force_video_time", False)),
            "selectedCourseIds": selected,
        }

    def update_web_settings(self, patch):
        with self._config_lock:
            stored = self._get_load_web_config()()
            settings = dict(stored.get("settings") or {})
            for key in ("speed", "jobs", "notopen_action"):
                if key in patch:
                    settings[key] = patch[key]
            for key in ("include_homework", "force_video_time"):
                if key in patch:
                    settings[key] = bool(patch[key])
            stored["settings"] = settings
            self._get_save_web_config()(stored)
        return self.get_web_settings()


_ChaoxingAgentBridge = ChaoxingAgentBridge

__all__ = ["ChaoxingAgentBridge"]
