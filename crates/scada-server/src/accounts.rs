use crate::{AppState, alarms::Trace, api::ApiError};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use scada_core::ScadaError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::RwLock,
};
use tokio::sync::{Mutex, watch};
use uuid::Uuid;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Operator,
    Admin,
}

pub mod passwords;
pub mod roles;
pub mod screens;
use passwords::{Password, Sessions};
use roles::{CustomRole, Permission};

type Grants = HashMap<Uuid, HashSet<String>>;
fn enabled() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct User {
    pub name: String,
    pub role: Role,
    #[serde(
        default,
        skip_deserializing,
        rename = "restrictedProjects",
        serialize_with = "screens::project_ids"
    )]
    pub screen_access: std::sync::Arc<screens::Policies>,
    #[serde(default)]
    pub custom_roles: std::collections::BTreeSet<String>,
    #[serde(default, skip_deserializing)]
    pub permissions: std::collections::BTreeSet<Permission>,
    #[serde(skip)]
    password: Option<Password>,
    #[serde(default, skip_deserializing)]
    has_password: bool,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    department: String,
    pub projects: Option<HashSet<Uuid>>,
    write_tags: Option<HashSet<String>>,
    project_writes: Option<Grants>,
    #[serde(default = "enabled")]
    enabled: bool,
    #[serde(default, skip_serializing)]
    token: String,
    #[serde(default, skip_deserializing)]
    pub managed: bool,
    #[serde(skip, default = "Uuid::new_v4")]
    pub revision: Uuid,
}
impl User {
    pub fn permits(&self, id: Uuid) -> bool {
        self.projects.as_ref().is_none_or(|ids| ids.contains(&id))
    }
    pub fn can_write(&self, id: Uuid, tag: &str) -> bool {
        self.has(Permission::Write)
            && self.permits(id)
            && self
                .write_tags
                .as_ref()
                .is_none_or(|tags| tags.contains(tag))
            && self
                .project_writes
                .as_ref()
                .is_none_or(|map| map.get(&id).is_some_and(|tags| tags.contains(tag)))
    }
    pub fn security_admin(&self) -> bool {
        self.role == Role::Admin
            && self.projects.is_none()
            && self.write_tags.is_none()
            && self.project_writes.is_none()
    }
}

fn digest(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

pub struct Accounts {
    users: RwLock<HashMap<String, User>>,
    changes: Mutex<()>,
    roles: RwLock<std::collections::BTreeMap<String, CustomRole>>,
    sessions: Sessions,
    pub updated: watch::Sender<()>,
}
impl Accounts {
    pub fn parse(config: &str) -> anyhow::Result<Self> {
        let users: Vec<User> = serde_json::from_str(config)
            .map_err(|_| anyhow::anyhow!("invalid SCADA_USERS JSON or role"))?;
        let mut accounts = HashMap::new();
        let mut names = HashSet::new();
        for mut u in users {
            anyhow::ensure!(
                !u.name.trim().is_empty() && names.insert(u.name.clone()),
                "empty or duplicate user name"
            );
            anyhow::ensure!(
                u.token.len() >= 32 && u.token.bytes().all(|b| b.is_ascii_graphic()),
                "each personal token needs at least 32 printable ASCII characters without spaces"
            );
            anyhow::ensure!(
                u.custom_roles.is_empty(),
                "startup accounts require built-in roles"
            );
            u.resolve(&Default::default())?;
            let key = digest(&std::mem::take(&mut u.token));
            anyhow::ensure!(accounts.insert(key, u).is_none(), "duplicate access token");
        }
        anyhow::ensure!(!accounts.is_empty(), "no users configured");
        Ok(Self {
            users: RwLock::new(accounts),
            changes: Mutex::new(()),
            roles: Default::default(),
            sessions: Default::default(),
            updated: watch::channel(()).0,
        })
    }
    pub fn load(&self, rows: Vec<serde_json::Value>) -> anyhow::Result<()> {
        let mut users = self.users.write().unwrap();
        let mut roles = self.roles.write().unwrap();
        for row in &rows {
            if let Some(record) = row.get("customRole") {
                let role: CustomRole = serde_json::from_value(record.clone())?;
                roles.insert(role.name.clone(), role);
            }
        }
        for mut row in rows {
            if row.get("customRole").is_some() {
                continue;
            }
            let hash = row["digest"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("missing account digest"))?
                .to_owned();
            let mut user: User = serde_json::from_value(row["policy"].take())?;
            user.managed = true;
            user.password = serde_json::from_value(row["password"].take())?;
            user.has_password = user.password.is_some();
            user.resolve(&roles)?;
            anyhow::ensure!(
                !users.contains_key(&hash) && !users.values().any(|u| u.name == user.name),
                "managed account conflicts with configured identity"
            );
            users.insert(hash, user);
        }
        Ok(())
    }
    pub fn by_name(&self, name: &str) -> Option<User> {
        self.users
            .read()
            .unwrap()
            .values()
            .find(|u| u.enabled && u.name == name)
            .cloned()
    }
    pub fn authenticate(&self, token: &str) -> Option<User> {
        self.lookup(token)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    role: Role,
    #[serde(default)]
    custom_roles: std::collections::BTreeSet<String>,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    department: String,
    enabled: bool,
    all_projects: bool,
    projects: HashSet<Uuid>,
    all_writes: bool,
    project_writes: Grants,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Create {
    name: String,
    policy: Policy,
    password: Option<String>,
}

pub async fn list(State(state): State<AppState>) -> Json<Vec<User>> {
    let mut users: Vec<_> = state
        .accounts
        .users
        .read()
        .unwrap()
        .values()
        .cloned()
        .collect();
    users.sort_by(|a, b| a.name.cmp(&b.name));
    Json(users)
}
type Reply = Result<Response, ApiError>;
pub async fn create(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Json(body): Json<Create>,
) -> Reply {
    change(
        &app,
        actor,
        body.name,
        Change::Create(body.policy, body.password),
    )
    .await
}
pub async fn update(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
    Json(policy): Json<Policy>,
) -> Reply {
    change(&app, actor, name, Change::Update(policy)).await
}
pub async fn rotate(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
) -> Reply {
    change(&app, actor, name, Change::Rotate).await
}
pub async fn remove(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
) -> Reply {
    change(&app, actor, name, Change::Remove).await
}
enum Change {
    Create(Policy, Option<String>),
    Password(Password),
    Revoke,
    Update(Policy),
    Rotate,
    Remove,
}
fn invalid(msg: &str) -> ApiError {
    ApiError(ScadaError::Validation(msg.into()))
}
async fn change(app: &AppState, actor: User, name: String, op: Change) -> Reply {
    let accounts = &app.accounts;
    let _guard = accounts.changes.lock().await;
    let (hash, before) = {
        let users = accounts.users.read().unwrap();
        if !users.values().any(|u| {
            u.revision == actor.revision
                && u.enabled
                && (u.security_admin() || (actor.name == name && matches!(op, Change::Password(_))))
        }) || (actor.name == name && !matches!(op, Change::Password(_)))
        {
            return Err(ApiError(ScadaError::Forbidden(
                "禁止修改当前账号或权限已变更".into(),
            )));
        }
        users
            .iter()
            .find(|(_, u)| u.name == name)
            .map(|(key, u)| (key.clone(), Some(u.clone())))
            .unwrap_or_default()
    };
    if name.is_empty()
        || name.chars().count() > 64
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || matches!(name.as_str(), "." | "..")
    {
        return Err(invalid(
            "账号限 1–64 位字母、数字、中文、点、下划线或连字符",
        ));
    }
    let create = matches!(op, Change::Create(..));
    if create && before.is_some() {
        return Err(invalid("账号名称已存在"));
    }
    if !create && before.is_none() {
        return Err(ApiError(ScadaError::NotFound("账号不存在".into())));
    }
    if before.as_ref().is_some_and(|u| !u.managed) {
        return Err(ApiError(ScadaError::Forbidden(
            "启动配置中的账号只能通过服务端配置修改".into(),
        )));
    }
    let issue = matches!(op, Change::Create(_, None) | Change::Rotate);
    let invalidate_token = matches!(op, Change::Password(_) | Change::Revoke)
        || matches!(op, Change::Create(_, Some(_)));
    let new_password = match &op {
        Change::Create(_, Some(input)) => Some(Password::new(input.clone()).await?),
        Change::Password(password) => Some(password.clone()),
        _ => None,
    };
    let after = match op {
        Change::Remove => None,
        Change::Rotate | Change::Password(_) | Change::Revoke => before.clone().map(|u| User {
            has_password: new_password.is_some() || u.has_password,
            password: new_password.or_else(|| u.password.clone()),
            revision: Uuid::new_v4(),
            ..u
        }),
        Change::Create(p, _) | Change::Update(p) => {
            if p.display_name.chars().count() > 64 || p.department.chars().count() > 64 {
                return Err(invalid("姓名、部门最多 64 个字符"));
            }
            if (p.all_projects && !p.projects.is_empty())
                || (p.all_writes && !p.project_writes.is_empty())
            {
                return Err(invalid("权限范围冲突，查看员不能写入"));
            }
            for id in &p.projects {
                app.manager.get(*id).await?;
            }
            for (id, tags) in &p.project_writes {
                if !p.all_projects && !p.projects.contains(id) {
                    return Err(invalid("测点不属于授权工程"));
                }
                let rt = app.manager.get(*id).await?;
                let config = rt.state.read().await;
                if tags.iter().any(|tag| {
                    !config
                        .config
                        .tags
                        .get(tag)
                        .is_some_and(|t| t.writable && t.scope != "system")
                }) {
                    return Err(invalid("授权列表中包含不存在或不可写的测点"));
                }
            }
            let password =
                new_password.or_else(|| before.as_ref().and_then(|u| u.password.clone()));
            let mut user = User {
                has_password: password.is_some(),
                password,
                custom_roles: p.custom_roles,
                screen_access: Default::default(),
                permissions: Default::default(),
                display_name: p.display_name.trim().into(),
                department: p.department.trim().into(),
                name: name.clone(),
                role: p.role,
                enabled: p.enabled,
                projects: (!p.all_projects).then_some(p.projects),
                write_tags: None,
                project_writes: (!p.all_writes).then_some(p.project_writes),
                managed: true,
                revision: Uuid::new_v4(),
                token: String::new(),
            };
            user.resolve(&accounts.roles.read().unwrap())
                .map_err(|_| invalid("角色不存在，请刷新重试"))?;
            if !user.has(Permission::Write)
                && (p.all_writes || user.project_writes.as_ref().is_some_and(|g| !g.is_empty()))
            {
                return Err(invalid("账号未获得变量写入权限"));
            }
            Some(user)
        }
    };
    let token = issue.then(|| format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple()));
    let new_hash = if invalidate_token {
        format!("disabled:{}", Uuid::new_v4())
    } else {
        token.as_deref().map(digest).unwrap_or_else(|| hash.clone())
    };
    let row = after.as_ref().map(|u| {
        let mut policy = json!(u);
        for field in [
            "managed",
            "hasPassword",
            "permissions",
            "restrictedProjects",
        ] {
            policy.as_object_mut().unwrap().remove(field);
        }
        json!({"policy":policy,"digest":new_hash,"password":u.password})
    });
    app.storage.store_account(&name, row).await?;
    {
        let mut users = accounts.users.write().unwrap();
        users.remove(&hash);
        if let Some(u) = &after {
            users.insert(new_hash, u.clone());
        }
    }
    accounts.sessions.forget(&name);
    accounts.updated.send_replace(());
    let mut res = (
        if create {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(json!({"user":after,"token":token})),
    )
        .into_response();
    res.extensions_mut()
        .insert(Trace(json!({"account":name,"before":before,"after":after})));
    Ok(res)
}
