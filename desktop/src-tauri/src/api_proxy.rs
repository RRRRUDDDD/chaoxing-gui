use serde::{Deserialize, Deserializer, Serialize};

/// Strictly-allowed backend API operations.
/// Everything else is refused at the host boundary — the webview never gets
/// a generic HTTP escape hatch.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiOperation {
    Login,
    LoginQrCreate,
    LoginQrStatus,
    LoginQrCancel,
    Courses,
    CourseStatistics,
    ConfigRead,
    ConfigWrite,
    Start,
    TaskStatus,
    TaskResume,
    TaskStop,
    TaskOpenDownloads,
    TaskCancelShutdown,
    TaskQuizReview,
    TaskFaceVerify,
    TaskCaptcha,
    TaskCaptchaResolve,
    TaskDetails,
    TaskLogs,
    HomeworkList,
    HomeworkRun,
    SecurityEncryptionRead,
    SecurityEncryptionWrite,
    DiagnosticsReport,
    Capabilities,
    AiRpc,
    AiLocalModelsScan,
}

/// The renderer can request only these operations and their explicit options.
#[derive(Debug)]
pub struct ApiRequest {
    pub operation: ApiOperation,
    pub payload: serde_json::Value,
    pub request_id: u64,
    pub task_id: Option<String>,
    pub after: Option<u64>,
    pub include_logs: Option<bool>,
    pub description: Option<String>,
}

impl<'de> Deserialize<'de> for ApiRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Fields {
            #[serde(deserialize_with = "string_operation")]
            operation: ApiOperation,
            // This key must exist even when its value is null; a plain Value
            // field without #[serde(default)] already enforces that.
            payload: serde_json::Value,
            request_id: u64,
            #[serde(default, deserialize_with = "present_option")]
            task_id: Option<String>,
            #[serde(default, deserialize_with = "present_option")]
            after: Option<u64>,
            #[serde(default, deserialize_with = "present_option")]
            include_logs: Option<bool>,
            #[serde(default, deserialize_with = "present_option")]
            description: Option<String>,
        }

        let fields: Fields = crate::deserialize_object(deserializer)?;
        Ok(Self {
            operation: fields.operation,
            payload: fields.payload,
            request_id: fields.request_id,
            task_id: fields.task_id,
            after: fields.after,
            include_logs: fields.include_logs,
            description: fields.description,
        })
    }
}

fn string_operation<'de, D: Deserializer<'de>>(deserializer: D) -> Result<ApiOperation, D::Error> {
    // Derived enums also accept tagged objects; the IPC contract requires a string.
    let operation = String::deserialize(deserializer)?;
    ApiOperation::deserialize(serde::de::value::StringDeserializer::<D::Error>::new(
        operation,
    ))
}

// Omission is allowed; an explicitly supplied null is not an operation option.
fn present_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

impl ApiRequest {
    /// Shape checks only (id, route, payload kind) — cheap enough to run at
    /// both the command and the forward layer without serializing anything.
    /// Body-size enforcement happens exactly once, in encoded_body().
    pub fn validate(&self) -> Result<(), ProxyError> {
        let invalid = |reason: &str| ProxyError::InvalidRequest {
            reason: reason.into(),
        };
        if !valid_request_id(self.request_id) {
            return Err(invalid(
                "requestId must be a positive JavaScript safe integer",
            ));
        }
        self.build_request_path()
            .map_err(|reason| ProxyError::InvalidRequest { reason })?;
        if self.operation.is_post() {
            if !self.payload.is_object() {
                return Err(invalid("POST payload must be a JSON object"));
            }
        } else if !self.payload.is_null() {
            return Err(invalid("GET operations require a null payload"));
        }
        Ok(())
    }

    /// Build the validated backend URL path + bounded query string for this request.
    pub fn build_request_path(&self) -> Result<String, String> {
        if !matches!(self.operation, ApiOperation::DiagnosticsReport) {
            if self.include_logs.is_some() {
                return Err(format!("{:?} does not accept includeLogs", self.operation));
            }
            if self.description.is_some() {
                return Err(format!("{:?} does not accept description", self.operation));
            }
        }
        let base = build_path(self.operation, self.task_id.as_deref(), self.after)?;
        if !matches!(self.operation, ApiOperation::DiagnosticsReport) {
            return Ok(base);
        }
        let mut params = Vec::new();
        if let Some(include_logs) = self.include_logs {
            params.push(format!(
                "include_logs={}",
                if include_logs { "true" } else { "false" }
            ));
        }
        if let Some(description) = self.description.as_deref() {
            if description.chars().count() > MAX_DIAGNOSTIC_DESCRIPTION {
                return Err("description 超过最大长度限制".into());
            }
            params.push(format!(
                "description={}",
                percent_encode_query_value(description)
            ));
        }
        if params.is_empty() {
            Ok(base)
        } else {
            Ok(format!("{base}?{}", params.join("&")))
        }
    }

    /// Serialize the POST body once and enforce the 1MB cap on the encoded
    /// form; GET operations carry no body.
    pub fn encoded_body(&self) -> Result<Option<Vec<u8>>, ProxyError> {
        if !self.operation.is_post() {
            return Ok(None);
        }
        let body =
            serde_json::to_vec(&self.payload).map_err(|error| ProxyError::InvalidRequest {
                reason: format!("payload serialization failed: {error}"),
            })?;
        let max_body = if matches!(self.operation, ApiOperation::AiRpc) {
            MAX_AI_REQUEST_BODY
        } else {
            MAX_REQUEST_BODY
        };
        if body.len() > max_body {
            return Err(ProxyError::InvalidRequest {
                reason: "请求体超过上限".into(),
            });
        }
        Ok(Some(body))
    }
}

impl ApiOperation {
    /// (method, path template). `{id}` is substituted with the validated taskId.
    pub fn route(&self) -> (&'static str, &'static str) {
        match self {
            ApiOperation::Login => ("POST", "/api/login"),
            ApiOperation::LoginQrCreate => ("POST", "/api/login/qr/create"),
            ApiOperation::LoginQrStatus => ("POST", "/api/login/qr/status"),
            ApiOperation::LoginQrCancel => ("POST", "/api/login/qr/cancel"),
            ApiOperation::Courses => ("POST", "/api/courses"),
            ApiOperation::CourseStatistics => ("POST", "/api/course/statistics"),
            ApiOperation::ConfigRead => ("GET", "/api/config"),
            ApiOperation::ConfigWrite => ("POST", "/api/config"),
            ApiOperation::Start => ("POST", "/api/start"),
            ApiOperation::TaskStatus => ("GET", "/api/task/{id}"),
            ApiOperation::TaskResume => ("POST", "/api/task/{id}/resume"),
            ApiOperation::TaskStop => ("POST", "/api/task/{id}/stop"),
            ApiOperation::TaskOpenDownloads => ("POST", "/api/task/{id}/open-downloads"),
            ApiOperation::TaskCancelShutdown => ("POST", "/api/task/{id}/cancel-shutdown"),
            ApiOperation::TaskQuizReview => ("POST", "/api/task/{id}/quiz-review"),
            ApiOperation::TaskFaceVerify => ("POST", "/api/task/{id}/face-verify"),
            ApiOperation::TaskCaptcha => ("GET", "/api/task/{id}/captcha"),
            ApiOperation::TaskCaptchaResolve => ("POST", "/api/task/{id}/captcha"),
            ApiOperation::TaskDetails => ("GET", "/api/task/{id}/details"),
            ApiOperation::TaskLogs => ("GET", "/api/logs/{id}"),
            ApiOperation::HomeworkList => ("POST", "/api/homework/list"),
            ApiOperation::HomeworkRun => ("POST", "/api/homework/run"),
            ApiOperation::SecurityEncryptionRead => ("GET", "/api/security/encryption"),
            ApiOperation::SecurityEncryptionWrite => ("POST", "/api/security/encryption"),
            ApiOperation::DiagnosticsReport => ("GET", "/api/diagnostics/report"),
            ApiOperation::Capabilities => ("GET", "/api/capabilities"),
            ApiOperation::AiRpc => ("POST", "/api/ai/rpc"),
            ApiOperation::AiLocalModelsScan => ("POST", "/api/ai/local-models/scan"),
        }
    }

    pub fn needs_task_id(&self) -> bool {
        matches!(
            self,
            ApiOperation::TaskStatus
                | ApiOperation::TaskResume
                | ApiOperation::TaskStop
                | ApiOperation::TaskOpenDownloads
                | ApiOperation::TaskCancelShutdown
                | ApiOperation::TaskQuizReview
                | ApiOperation::TaskFaceVerify
                | ApiOperation::TaskCaptcha
                | ApiOperation::TaskCaptchaResolve
                | ApiOperation::TaskDetails
                | ApiOperation::TaskLogs
        )
    }

    pub fn is_post(&self) -> bool {
        self.route().0 == "POST"
    }
}

pub const MAX_REQUEST_BODY: usize = 1024 * 1024;
pub const MAX_AI_REQUEST_BODY: usize = 4 * 1024 * 1024;
pub const MAX_RESPONSE_BODY: usize = 4 * (1024 * 1024);
pub const MAX_REQUEST_ID: u64 = (1u64 << 53) - 1;
/// Cursor bound for TaskLogs `after` (matches backend int ids; u32 is generous).
pub const MAX_LOG_CURSOR: u64 = u32::MAX as u64;
/// Character cap for DiagnosticsReport `description` (matches Flask route `[:2000]`).
pub const MAX_DIAGNOSTIC_DESCRIPTION: usize = 2000;

fn percent_encode_query_value(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

pub fn valid_request_id(request_id: u64) -> bool {
    (1..=MAX_REQUEST_ID).contains(&request_id)
}

pub fn valid_task_id(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= 128
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub fn valid_log_cursor(after: u64) -> bool {
    after <= MAX_LOG_CURSOR
}

/// Build the URL path for an operation. Caller must have validated inputs.
pub fn build_path(
    op: ApiOperation,
    task_id: Option<&str>,
    after: Option<u64>,
) -> Result<String, String> {
    let (_, template) = op.route();
    if !op.needs_task_id() && task_id.is_some() {
        return Err(format!("{op:?} does not accept taskId"));
    }
    if !matches!(op, ApiOperation::TaskLogs) && after.is_some() {
        return Err(format!("{op:?} does not accept after"));
    }
    if op.needs_task_id() {
        let id = task_id.ok_or_else(|| format!("{op:?} requires taskId"))?;
        if !valid_task_id(id) {
            return Err("invalid taskId".into());
        }
        let path = template.replace("{id}", id);
        if matches!(op, ApiOperation::TaskLogs) {
            let cursor = after.ok_or_else(|| "TaskLogs requires after cursor".to_string())?;
            if !valid_log_cursor(cursor) {
                return Err("invalid log cursor".into());
            }
            return Ok(format!("{path}?after={cursor}"));
        }
        Ok(path)
    } else {
        Ok(template.to_string())
    }
}

/// Wire shape returned to the renderer: { status, body } — mirrors axios semantics
/// (status preserved; 409/404 handled by existing frontend branches).
#[derive(Debug, Serialize)]
pub struct ProxyResponse {
    pub status: u16,
    pub body: serde_json::Value,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ProxyError {
    /// Backend not ready / stopped.
    BackendNotReady { phase: String },
    /// Request rejected by host validation.
    InvalidRequest { reason: String },
    /// Network-level failure talking to the backend.
    Network { reason: String },
    /// The complete HTTP exchange, including the response body, timed out.
    Timeout { reason: String },
    /// Cancelled via api_cancel.
    Cancelled,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn p2_object_boundary_rejects_positional_api_request_deserialization() {
        for raw in [
            serde_json::json!(["taskLogs", null, 1, "t", 0]),
            serde_json::json!(["start", {}, 1]),
        ] {
            assert!(
                serde_json::from_value::<ApiRequest>(raw.clone()).is_err(),
                "accepted {raw}"
            );
        }
    }

    #[test]
    fn dto_rejects_unknown_operation() {
        let raw = r#""notAnOperation""#;
        assert!(serde_json::from_str::<ApiOperation>(raw).is_err());
    }

    #[test]
    fn dto_rejects_non_string_operation() {
        for operation in [
            serde_json::json!({"configRead": null}),
            serde_json::json!({"start": null}),
            serde_json::json!(["configRead"]),
            serde_json::Value::Null,
            serde_json::json!(true),
            serde_json::json!(1),
        ] {
            let raw = serde_json::json!({"operation": operation, "payload": null, "requestId": 1});
            assert!(
                serde_json::from_value::<ApiRequest>(raw.clone()).is_err(),
                "accepted operation value: {raw}"
            );
            assert!(
                serde_json::from_str::<ApiRequest>(&raw.to_string()).is_err(),
                "accepted operation JSON: {raw}"
            );
        }
    }

    #[test]
    fn dto_requires_exact_fields_and_operation_options() {
        for raw in [
            serde_json::json!({"operation":"configRead", "requestId":1}),
            serde_json::json!({"operation":"configRead", "requestId":1, "payload":null, "url":"http://example.invalid"}),
            serde_json::json!({"operation":"configRead", "requestId":1, "payload":null, "taskId":null}),
            serde_json::json!({"operation":"configRead", "requestId":1, "payload":null, "after":null}),
            serde_json::json!({"operation":"configRead", "requestId":1.5, "payload":null}),
            serde_json::json!({"operation":"configRead", "requestId":-1, "payload":null}),
            serde_json::json!({"operation":"task-status", "requestId":1, "payload":null}),
        ] {
            assert!(
                serde_json::from_value::<ApiRequest>(raw.clone()).is_err(),
                "{raw}"
            );
        }
        for raw in [
            serde_json::json!({"operation":"configRead", "requestId":0, "payload":null}),
            serde_json::json!({"operation":"configRead", "requestId":MAX_REQUEST_ID + 1, "payload":null}),
            serde_json::json!({"operation":"configRead", "requestId":1, "payload":null, "taskId":"t"}),
            serde_json::json!({"operation":"taskStatus", "requestId":1, "payload":null, "taskId":"t", "after":0}),
            serde_json::json!({"operation":"start", "requestId":1, "payload":null}),
            serde_json::json!({"operation":"taskLogs", "requestId":1, "payload":null, "taskId":"t"}),
        ] {
            let request = serde_json::from_value::<ApiRequest>(raw.clone()).unwrap();
            assert!(request.validate().is_err(), "{raw}");
        }
    }

    #[test]
    fn task_stop_keeps_post_payload_and_task_path_boundaries() {
        let raw = serde_json::json!({
            "operation": "taskStop", "requestId": 1,
            "payload": {"username": "fixture"}, "taskId": "t-1_2"
        });
        let request: ApiRequest = serde_json::from_value(raw.clone()).unwrap();
        request.validate().unwrap();
        assert_eq!(request.operation.route(), ("POST", "/api/task/{id}/stop"));
        assert_eq!(
            build_path(request.operation, request.task_id.as_deref(), None).unwrap(),
            "/api/task/t-1_2/stop"
        );
        for (field, value) in [
            ("payload", serde_json::Value::Null),
            ("payload", serde_json::json!([])),
            ("taskId", serde_json::json!("../bad")),
            ("taskId", serde_json::json!("a%2fb")),
            ("after", serde_json::json!(0)),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            let request: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(request.validate().is_err(), "accepted invalid {field}");
        }
        let mut missing_id = raw;
        missing_id.as_object_mut().unwrap().remove("taskId");
        let request: ApiRequest = serde_json::from_value(missing_id).unwrap();
        assert!(request.validate().is_err());
    }

    #[test]
    fn task_open_downloads_keeps_post_payload_and_task_path_boundaries() {
        let raw = serde_json::json!({
            "operation": "taskOpenDownloads", "requestId": 1,
            "payload": {"username": "fixture"}, "taskId": "t-1_2"
        });
        let request: ApiRequest = serde_json::from_value(raw.clone()).unwrap();
        request.validate().unwrap();
        assert_eq!(
            request.operation.route(),
            ("POST", "/api/task/{id}/open-downloads")
        );
        assert_eq!(
            build_path(request.operation, request.task_id.as_deref(), None).unwrap(),
            "/api/task/t-1_2/open-downloads"
        );
        for (field, value) in [
            ("payload", serde_json::Value::Null),
            ("payload", serde_json::json!([])),
            ("payload", serde_json::json!("fixture")),
            ("taskId", serde_json::json!("")),
            ("taskId", serde_json::json!("../bad")),
            ("taskId", serde_json::json!("a%2fb")),
            ("taskId", serde_json::json!("a b")),
            ("taskId", serde_json::json!("a".repeat(129))),
            ("taskId", serde_json::json!("t?after=0")),
            ("after", serde_json::json!(0)),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            let request: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(request.validate().is_err(), "accepted invalid {field}");
        }
        for (field, value) in [
            ("taskId", serde_json::Value::Null),
            ("after", serde_json::Value::Null),
            ("query", serde_json::json!({"username": "fixture"})),
            ("url", serde_json::json!("file:///downloads")),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            assert!(serde_json::from_value::<ApiRequest>(invalid).is_err());
        }
        let mut missing_id = raw;
        missing_id.as_object_mut().unwrap().remove("taskId");
        let request: ApiRequest = serde_json::from_value(missing_id).unwrap();
        assert!(request.validate().is_err());
    }

    #[test]
    fn task_cancel_shutdown_keeps_post_payload_and_task_path_boundaries() {
        let raw = serde_json::json!({
            "operation": "taskCancelShutdown", "requestId": 1,
            "payload": {"username": "fixture"}, "taskId": "t-1_2"
        });
        let request: ApiRequest = serde_json::from_value(raw.clone()).unwrap();
        request.validate().unwrap();
        assert_eq!(
            request.operation.route(),
            ("POST", "/api/task/{id}/cancel-shutdown")
        );
        assert_eq!(
            build_path(request.operation, request.task_id.as_deref(), None).unwrap(),
            "/api/task/t-1_2/cancel-shutdown"
        );
        for (field, value) in [
            ("payload", serde_json::Value::Null),
            ("payload", serde_json::json!([])),
            ("taskId", serde_json::json!("../bad")),
            ("taskId", serde_json::json!("a%2fb")),
            ("after", serde_json::json!(0)),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            let request: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(request.validate().is_err(), "accepted invalid {field}");
        }
        let mut missing_id = raw;
        missing_id.as_object_mut().unwrap().remove("taskId");
        let request: ApiRequest = serde_json::from_value(missing_id).unwrap();
        assert!(request.validate().is_err());
    }

    #[test]
    fn task_quiz_review_keeps_post_payload_and_task_path_boundaries() {
        let raw = serde_json::json!({
            "operation": "taskQuizReview", "requestId": 1,
            "payload": {
                "username": "fixture",
                "action": "submit",
                "review_id": "rev-1",
                "editedAnswers": {"q-1": "A"},
                "saveCorrections": true
            },
            "taskId": "t-1_2"
        });
        let request: ApiRequest = serde_json::from_value(raw.clone()).unwrap();
        request.validate().unwrap();
        assert_eq!(
            request.operation.route(),
            ("POST", "/api/task/{id}/quiz-review")
        );
        assert_eq!(
            build_path(request.operation, request.task_id.as_deref(), None).unwrap(),
            "/api/task/t-1_2/quiz-review"
        );
        for (field, value) in [
            ("payload", serde_json::Value::Null),
            ("payload", serde_json::json!([])),
            ("taskId", serde_json::json!("../bad")),
            ("taskId", serde_json::json!("a%2fb")),
            ("after", serde_json::json!(0)),
        ] {
            let mut invalid = raw.clone();
            invalid[field] = value;
            let request: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(request.validate().is_err(), "accepted invalid {field}");
        }
        let mut missing_id = raw;
        missing_id.as_object_mut().unwrap().remove("taskId");
        let request: ApiRequest = serde_json::from_value(missing_id).unwrap();
        assert!(request.validate().is_err());
    }

    #[test]
    fn start_keeps_course_tool_payloads() {
        for (task_type, tool_options) in [
            ("visits", serde_json::json!({"count": 10, "interval": 30})),
            ("catalog", serde_json::json!({"purpose": "download"})),
            (
                "video_time",
                serde_json::json!({"source_task_id": "catalog-1", "resource_ids": ["video-1"], "minutes": 0.5}),
            ),
            (
                "download",
                serde_json::json!({"source_task_id": "catalog-1", "resource_ids": ["file-1"]}),
            ),
        ] {
            let payload = serde_json::json!({
                "username": "fixture", "password": "", "use_cookies": true,
                "course_list": ["course-1"], "task_type": task_type,
                "tool_options": tool_options
            });
            let request: ApiRequest = serde_json::from_value(serde_json::json!({
                "operation": "start", "requestId": 1, "payload": payload
            }))
            .unwrap();
            request.validate().unwrap();
            assert_eq!(request.operation.route(), ("POST", "/api/start"));
            assert_eq!(request.payload, payload);
        }
    }

    #[test]
    fn dto_accepts_all_camel_case_operations() {
        for operation in [
            "login",
            "loginQrCreate",
            "loginQrStatus",
            "loginQrCancel",
            "courses",
            "courseStatistics",
            "configRead",
            "configWrite",
            "start",
            "taskStatus",
            "taskResume",
            "taskStop",
            "taskOpenDownloads",
            "taskCancelShutdown",
            "taskQuizReview",
            "taskFaceVerify",
            "taskCaptcha",
            "taskCaptchaResolve",
            "taskDetails",
            "taskLogs",
            "homeworkList",
            "homeworkRun",
            "securityEncryptionRead",
            "securityEncryptionWrite",
            "diagnosticsReport",
            "aiRpc",
            "aiLocalModelsScan",
        ] {
            let mut raw = serde_json::json!({"operation":operation, "requestId":MAX_REQUEST_ID, "payload":null});
            if matches!(
                operation,
                "login"
                    | "loginQrCreate"
                    | "loginQrStatus"
                    | "loginQrCancel"
                    | "courses"
                    | "courseStatistics"
                    | "configWrite"
                    | "start"
                    | "taskResume"
                    | "taskStop"
                    | "taskOpenDownloads"
                    | "taskCancelShutdown"
                    | "taskQuizReview"
                    | "taskFaceVerify"
                    | "taskCaptchaResolve"
                    | "homeworkList"
                    | "homeworkRun"
                    | "securityEncryptionWrite"
                    | "aiRpc"
                    | "aiLocalModelsScan"
            ) {
                raw["payload"] = serde_json::json!({"username":"fixture"});
            }
            if matches!(
                operation,
                "taskStatus"
                    | "taskResume"
                    | "taskStop"
                    | "taskOpenDownloads"
                    | "taskCancelShutdown"
                    | "taskQuizReview"
                    | "taskFaceVerify"
                    | "taskCaptcha"
                    | "taskCaptchaResolve"
                    | "taskDetails"
                    | "taskLogs"
            ) {
                raw["taskId"] = "t-1".into();
            }
            if operation == "taskLogs" {
                raw["after"] = 0.into();
            }
            serde_json::from_value::<ApiRequest>(raw)
                .unwrap()
                .validate()
                .unwrap();
        }
    }

    #[test]
    fn task_id_whitelist() {
        assert!(valid_task_id("abc-DEF_123"));
        assert!(!valid_task_id("../etc"));
        assert!(!valid_task_id("a b"));
        assert!(!valid_task_id(""));
        assert!(!valid_task_id(&"x".repeat(129)));
        assert!(valid_task_id(&"x".repeat(128)));
    }

    #[test]
    fn path_building() {
        assert_eq!(
            build_path(ApiOperation::Login, None, None).unwrap(),
            "/api/login"
        );
        assert_eq!(
            build_path(ApiOperation::LoginQrCreate, None, None).unwrap(),
            "/api/login/qr/create"
        );
        assert_eq!(
            build_path(ApiOperation::LoginQrStatus, None, None).unwrap(),
            "/api/login/qr/status"
        );
        assert_eq!(
            build_path(ApiOperation::LoginQrCancel, None, None).unwrap(),
            "/api/login/qr/cancel"
        );
        assert_eq!(
            build_path(ApiOperation::TaskStatus, Some("t-1_2"), None).unwrap(),
            "/api/task/t-1_2"
        );
        assert_eq!(
            build_path(ApiOperation::TaskResume, Some("t1"), None).unwrap(),
            "/api/task/t1/resume"
        );
        assert_eq!(
            build_path(ApiOperation::TaskDetails, Some("t1"), None).unwrap(),
            "/api/task/t1/details"
        );
        assert_eq!(
            build_path(ApiOperation::TaskLogs, Some("t1"), Some(42)).unwrap(),
            "/api/logs/t1?after=42"
        );
        assert!(build_path(ApiOperation::TaskStatus, None, None).is_err());
        assert!(build_path(ApiOperation::TaskResume, None, None).is_err());
        assert!(build_path(ApiOperation::TaskResume, Some("../bad"), None).is_err());
        assert!(build_path(ApiOperation::TaskResume, Some("t1"), Some(1)).is_err());
        assert!(build_path(ApiOperation::TaskStatus, Some("../bad"), None).is_err());
        assert!(build_path(ApiOperation::TaskLogs, Some("t1"), None).is_err());
    }

    #[test]
    fn log_cursor_bounds() {
        assert!(valid_log_cursor(0));
        assert!(valid_log_cursor(u32::MAX as u64));
        assert!(!valid_log_cursor(u32::MAX as u64 + 1));
    }

    #[test]
    fn diagnostics_report_and_local_models_scan_boundaries() {
        let plain: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "diagnosticsReport",
            "requestId": 1,
            "payload": null
        }))
        .unwrap();
        plain.validate().unwrap();
        assert_eq!(
            plain.build_request_path().unwrap(),
            "/api/diagnostics/report"
        );

        let with_params: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "diagnosticsReport",
            "requestId": 2,
            "payload": null,
            "includeLogs": false,
            "description": "a&b=1 问题"
        }))
        .unwrap();
        with_params.validate().unwrap();
        assert_eq!(
            with_params.build_request_path().unwrap(),
            "/api/diagnostics/report?include_logs=false&description=a%26b%3D1%20%E9%97%AE%E9%A2%98"
        );

        let too_long: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "diagnosticsReport",
            "requestId": 3,
            "payload": null,
            "description": "x".repeat(MAX_DIAGNOSTIC_DESCRIPTION + 1)
        }))
        .unwrap();
        assert!(too_long.validate().is_err());

        for invalid in [
            serde_json::json!({"operation": "diagnosticsReport", "requestId": 4, "payload": {}}),
            serde_json::json!({"operation": "configRead", "requestId": 5, "payload": null, "includeLogs": true}),
            serde_json::json!({"operation": "configRead", "requestId": 6, "payload": null, "description": "x"}),
            serde_json::json!({"operation": "aiLocalModelsScan", "requestId": 7, "payload": null}),
            serde_json::json!({"operation": "aiLocalModelsScan", "requestId": 8, "payload": {}, "includeLogs": true}),
        ] {
            let req: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(req.validate().is_err());
        }

        for null_opt in [
            serde_json::json!({"operation": "diagnosticsReport", "requestId": 9, "payload": null, "includeLogs": null}),
            serde_json::json!({"operation": "diagnosticsReport", "requestId": 10, "payload": null, "description": null}),
        ] {
            assert!(serde_json::from_value::<ApiRequest>(null_opt).is_err());
        }

        let scan: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "aiLocalModelsScan",
            "requestId": 11,
            "payload": {"host": "127.0.0.1", "ports": [11434]}
        }))
        .unwrap();
        scan.validate().unwrap();
        assert_eq!(
            scan.build_request_path().unwrap(),
            "/api/ai/local-models/scan"
        );
    }

    #[test]
    fn stage2_course_statistics_and_task_captcha_boundaries() {
        let stats: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "courseStatistics",
            "requestId": 12,
            "payload": {"username": "u", "use_cookies": true, "course_id": "1", "clazz_id": "2"}
        }))
        .unwrap();
        stats.validate().unwrap();
        assert_eq!(
            stats.build_request_path().unwrap(),
            "/api/course/statistics"
        );

        let get_captcha: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "taskCaptcha",
            "requestId": 13,
            "payload": null,
            "taskId": "t-1_2"
        }))
        .unwrap();
        get_captcha.validate().unwrap();
        assert_eq!(
            get_captcha.build_request_path().unwrap(),
            "/api/task/t-1_2/captcha"
        );

        let resolve_captcha: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "taskCaptchaResolve",
            "requestId": 14,
            "payload": {"username": "u", "action": "submit", "code": "ABCD", "captcha_id": "c-1"},
            "taskId": "t-1_2"
        }))
        .unwrap();
        resolve_captcha.validate().unwrap();
        assert_eq!(
            resolve_captcha.build_request_path().unwrap(),
            "/api/task/t-1_2/captcha"
        );

        for invalid in [
            serde_json::json!({"operation": "courseStatistics", "requestId": 15, "payload": null}),
            serde_json::json!({"operation": "courseStatistics", "requestId": 16, "payload": {}, "taskId": "t-1"}),
            serde_json::json!({"operation": "taskCaptcha", "requestId": 17, "payload": {}, "taskId": "t-1"}),
            serde_json::json!({"operation": "taskCaptcha", "requestId": 18, "payload": null}),
            serde_json::json!({"operation": "taskCaptcha", "requestId": 19, "payload": null, "taskId": "../bad"}),
            serde_json::json!({"operation": "taskCaptchaResolve", "requestId": 20, "payload": null, "taskId": "t-1"}),
            serde_json::json!({"operation": "taskCaptchaResolve", "requestId": 21, "payload": {}}),
        ] {
            let req: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(req.validate().is_err());
        }
    }

    #[test]
    fn stage3_security_encryption_boundaries() {
        let read_req: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "securityEncryptionRead",
            "requestId": 22,
            "payload": null
        }))
        .unwrap();
        read_req.validate().unwrap();
        assert_eq!(
            read_req.build_request_path().unwrap(),
            "/api/security/encryption"
        );

        let write_req: ApiRequest = serde_json::from_value(serde_json::json!({
            "operation": "securityEncryptionWrite",
            "requestId": 23,
            "payload": {"enabled": true}
        }))
        .unwrap();
        write_req.validate().unwrap();
        assert_eq!(
            write_req.build_request_path().unwrap(),
            "/api/security/encryption"
        );

        for invalid in [
            serde_json::json!({"operation": "securityEncryptionRead", "requestId": 24, "payload": {}}),
            serde_json::json!({"operation": "securityEncryptionRead", "requestId": 25, "payload": null, "taskId": "t-1"}),
            serde_json::json!({"operation": "securityEncryptionWrite", "requestId": 26, "payload": null}),
            serde_json::json!({"operation": "securityEncryptionWrite", "requestId": 27, "payload": {}, "includeLogs": true}),
        ] {
            let req: ApiRequest = serde_json::from_value(invalid).unwrap();
            assert!(req.validate().is_err());
        }
    }
}
