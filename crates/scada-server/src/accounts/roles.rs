use super::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    Acknowledge,
    Write,
    Recipe,
    Lifecycle,
    Export,
    Screens,
    AlarmRules,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomRole {
    pub(super) name: String,
    description: String,
    #[serde(default, rename = "screenAccess")]
    screen_access: Option<screens::Policies>,
    permissions: BTreeSet<Permission>,
}
impl User {
    pub fn has(&self, permission: Permission) -> bool {
        self.permissions.contains(&permission)
    }
    pub(super) fn resolve(&mut self, roles: &BTreeMap<String, CustomRole>) -> anyhow::Result<()> {
        use Permission::*;
        self.permissions = match self.role {
            Role::Viewer => BTreeSet::new(),
            Role::Operator => [Acknowledge, Write, Recipe].into(),
            Role::Admin => [
                Acknowledge,
                Write,
                Recipe,
                Lifecycle,
                Export,
                Screens,
                AlarmRules,
            ]
            .into(),
        };
        let mut access = screens::Policies::new();
        for name in &self.custom_roles {
            let role = roles
                .get(name)
                .ok_or_else(|| anyhow::anyhow!("unknown role {name}"))?;
            self.permissions.extend(&role.permissions);
            if !self.security_admin()
                && let Some(policy) = &role.screen_access
            {
                screens::merge(&mut access, policy);
            }
        }
        self.screen_access = std::sync::Arc::new(access);
        Ok(())
    }
}

pub async fn list(State(state): State<AppState>) -> Json<Vec<CustomRole>> {
    Json(
        state
            .accounts
            .roles
            .read()
            .unwrap()
            .values()
            .cloned()
            .collect(),
    )
}
pub async fn create(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Json(role): Json<CustomRole>,
) -> Reply {
    change_role(app, actor, role.name.clone(), Some(role), true).await
}
pub async fn update(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
    Json(role): Json<CustomRole>,
) -> Reply {
    change_role(app, actor, name, Some(role), false).await
}
pub async fn remove(
    State(app): State<AppState>,
    Extension(actor): Extension<User>,
    Path(name): Path<String>,
) -> Reply {
    change_role(app, actor, name, None, false).await
}
async fn change_role(
    app: AppState,
    actor: User,
    name: String,
    mut after: Option<CustomRole>,
    create: bool,
) -> Reply {
    let accounts = &app.accounts;
    let _guard = accounts.changes.lock().await;
    if !accounts
        .by_name(&actor.name)
        .is_some_and(|u| u.revision == actor.revision && u.security_admin())
    {
        return Err(ScadaError::Forbidden("管理权限已变更".into()).into());
    }
    if name.is_empty()
        || name.chars().count() > 48
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
        || matches!(
            name.to_lowercase().as_str(),
            "admin" | "operator" | "viewer" | "管理员" | "操作员" | "查看员"
        )
        || after
            .as_ref()
            .is_some_and(|r| r.name != name || r.description.chars().count() > 200)
    {
        return Err(invalid(
            "角色名称限 1–48 位中文、字母、数字、下划线或连字符，不能使用内置名称或重命名，说明最多 200 字",
        ));
    }
    let mut roles = accounts.roles.read().unwrap().clone();
    let before = roles.remove(&name);
    if create == before.is_some() {
        return Err(invalid(if create {
            "角色已存在"
        } else {
            "角色不存在"
        }));
    }
    if let Some(role) = &mut after {
        // Older clients can edit general permissions without clearing the screen allowlist.
        if role.screen_access.is_none() {
            role.screen_access = before.as_ref().and_then(|r| r.screen_access.clone());
        }
        screens::validate(
            &app,
            role.screen_access.get_or_insert_with(Default::default),
        )
        .await?;
        roles.insert(name.clone(), role.clone());
    }
    let mut changed = Vec::new();
    for (key, user) in accounts
        .users
        .read()
        .unwrap()
        .iter()
        .filter(|(_, u)| u.custom_roles.contains(&name))
    {
        if after.is_none() {
            return Err(invalid("角色仍有用户使用，请先解除分配"));
        }
        let mut next = user.clone();
        next.resolve(&roles).map_err(|_| invalid("角色不存在"))?;
        next.revision = Uuid::new_v4();
        changed.push((key.clone(), next));
    }
    // ':' is forbidden in account names. Role rows use a distinct namespace in security_accounts.
    app.storage
        .store_account(
            &format!("role:{name}"),
            after.as_ref().map(|r| json!({"customRole":r})),
        )
        .await?;
    {
        let mut users = accounts.users.write().unwrap();
        *accounts.roles.write().unwrap() = roles;
        for (key, user) in changed {
            accounts.sessions.forget(&user.name);
            users.insert(key, user);
        }
    }
    accounts.updated.send_replace(());
    let mut res = Json(json!({"role":after})).into_response();
    res.extensions_mut().insert(Trace(
        json!({"roleName":name,"before":before,"after":after}),
    ));
    Ok(res)
}
