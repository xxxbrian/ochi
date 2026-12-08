use std::{
    fs::File,
    future::Future,
    io::Write,
    path::{Path, PathBuf},
    pin::Pin,
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

use nsh::{
    activity,
    jni::{
        JNIEnv,
        errors::{Error as JavaError, Result as JavaResult},
        objects::{GlobalRef, JObject, JString, JValue},
    },
};

use super::{InstalledVersion, Job, Outcome, Release, Verification};
use crate::android_updates::release::MAX_SAFE_VERSION_CODE;

const APK_TYPE: &str = "application/vnd.android.package-archive";
const INTENT: &str = "android/content/Intent";
const INSTALL: &str = "android.intent.action.INSTALL_PACKAGE";
const SETTINGS: &str = "android.settings.MANAGE_UNKNOWN_APP_SOURCES";
const MATCH_DEFAULT_SYSTEM: i32 = 0x0001_0000 | 0x0010_0000;
const GRANT_READ: i32 = 1;
pub(super) const CHUNK_SIZE: usize = 64 * 1024;
type ActivityResult =
    Pin<Box<dyn Future<Output = Result<activity::ActivityResult, activity::ActivityError>> + Send>>;

fn context() -> JObject<'static> {
    // SAFETY: NSH initializes ndk-context with the application's global Context
    // before the first view can run any native module. The VM owns it for the process.
    unsafe { JObject::from_raw(ndk_context::android_context().context().cast()) }
}

fn string(env: &mut JNIEnv<'_>, value: JObject<'_>) -> JavaResult<String> {
    if value.is_null() {
        return Err(JavaError::NullPtr("Android string"));
    }
    let value = JString::from(value);
    Ok(env.get_string(&value)?.into())
}

fn manager<'a>(env: &mut JNIEnv<'a>) -> JavaResult<JObject<'a>> {
    env.call_method(
        context(),
        "getPackageManager",
        "()Landroid/content/pm/PackageManager;",
        &[],
    )?
    .l()
}

fn running_package_name(env: &mut JNIEnv<'_>) -> JavaResult<String> {
    let name = env
        .call_method(context(), "getPackageName", "()Ljava/lang/String;", &[])?
        .l()?;
    string(env, name)
}

fn package_info(
    env: &mut JNIEnv<'_>,
    method: &str,
    query: &str,
) -> JavaResult<(String, InstalledVersion)> {
    let package_manager = manager(env)?;
    let query = env.new_string(query)?;
    let info = env
        .call_method(
            package_manager,
            method,
            "(Ljava/lang/String;I)Landroid/content/pm/PackageInfo;",
            &[JValue::Object(&query), JValue::Int(0)],
        )?
        .l()?;
    if info.is_null() {
        return Err(JavaError::NullPtr("package information"));
    }
    let name = env
        .get_field(&info, "packageName", "Ljava/lang/String;")?
        .l()?;
    let version = env
        .get_field(&info, "versionName", "Ljava/lang/String;")?
        .l()?;
    let sdk = env
        .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
        .i()?;
    let code = if sdk >= 28 {
        env.call_method(&info, "getLongVersionCode", "()J", &[])?
            .j()?
    } else {
        i64::from(env.get_field(&info, "versionCode", "I")?.i()?)
    };
    Ok((
        string(env, name)?,
        InstalledVersion {
            name: string(env, version)?,
            code,
        },
    ))
}

pub(super) fn installed() -> Outcome<InstalledVersion> {
    installed_package().map(|(_, version)| version)
}

fn installed_package() -> Outcome<(String, InstalledVersion)> {
    let (running, (package, version)) = nsh::with_env(|env| {
        let running = running_package_name(env)?;
        let info = package_info(env, "getPackageInfo", &running)?;
        Ok((running, info))
    })
    .map_err(|_| "package")?;
    if package != running || !(0..=MAX_SAFE_VERSION_CODE).contains(&version.code) {
        return Err("package");
    }
    Ok((package, version))
}

pub(super) fn verify_package(path: &Path, release: &Release) -> Outcome<()> {
    let (installed_package, installed) = installed_package()?;
    let (archive_package, archived) =
        nsh::with_env(|env| package_info(env, "getPackageArchiveInfo", &path.to_string_lossy()))
            .map_err(|_| "package")?;
    if release.matches_archive(
        &installed_package,
        installed.code,
        &archive_package,
        &archived.name,
        archived.code,
    ) {
        Ok(())
    } else {
        Err("package")
    }
}

pub(super) fn cache_dir() -> Outcome<PathBuf> {
    nsh::with_env(|env| {
        let cache = env
            .call_method(context(), "getCacheDir", "()Ljava/io/File;", &[])?
            .l()?;
        let path = env
            .call_method(cache, "getCanonicalPath", "()Ljava/lang/String;", &[])?
            .l()?;
        Ok(PathBuf::from(string(env, path)?).join("ochi-client-updates"))
    })
    .map_err(|_| "download")
}

pub(super) fn can_install() -> Outcome<bool> {
    nsh::with_env(|env| {
        let manager = manager(env)?;
        env.call_method(manager, "canRequestPackageInstalls", "()Z", &[])?
            .z()
    })
    .map_err(|_| "permission")
}

fn intent<'a>(env: &mut JNIEnv<'a>, action: &str) -> JavaResult<JObject<'a>> {
    let action = env.new_string(action)?;
    env.new_object(INTENT, "(Ljava/lang/String;)V", &[JValue::Object(&action)])
}

pub(super) async fn open_permission_settings() -> Outcome<()> {
    let started = nsh::with_env(|env| {
        let intent = intent(env, SETTINGS)?;
        let package = running_package_name(env)?;
        let package = env.new_string(format!("package:{package}"))?;
        let uri = env
            .call_static_method(
                "android/net/Uri",
                "parse",
                "(Ljava/lang/String;)Landroid/net/Uri;",
                &[JValue::Object(&package)],
            )?
            .l()?;
        env.call_method(
            &intent,
            "setData",
            "(Landroid/net/Uri;)Landroid/content/Intent;",
            &[JValue::Object(&uri)],
        )?;
        let result: ActivityResult = Box::pin(activity::start_for_result(env, &intent));
        Ok(result)
    })
    .map_err(|_| "permission")?;
    started.await.map(|_| ()).map_err(|_| "permission")
}

pub(super) async fn open_installer(path: &Path) -> Outcome<()> {
    let started = nsh::with_env(|env| {
        let Some(uri) = activity::content_uri(env, path).ok().flatten() else {
            return Ok(None);
        };
        let intent = intent(env, INSTALL)?;
        let mime = env.new_string(APK_TYPE)?;
        env.call_method(
            &intent,
            "setDataAndType",
            "(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(uri.uri.as_obj()), JValue::Object(&mime)],
        )?;
        // Resolve among system apps only, then pin the URI grant to that exact activity.
        let manager = manager(env)?;
        let matches = env
            .call_method(
                manager,
                "queryIntentActivities",
                "(Landroid/content/Intent;I)Ljava/util/List;",
                &[JValue::Object(&intent), JValue::Int(MATCH_DEFAULT_SYSTEM)],
            )?
            .l()?;
        if env.call_method(&matches, "isEmpty", "()Z", &[])?.z()? {
            return Ok(None);
        }
        let resolved = env
            .call_method(matches, "get", "(I)Ljava/lang/Object;", &[JValue::Int(0)])?
            .l()?;
        let target = env
            .get_field(
                resolved,
                "activityInfo",
                "Landroid/content/pm/ActivityInfo;",
            )?
            .l()?;
        let target_package = env
            .get_field(&target, "packageName", "Ljava/lang/String;")?
            .l()?;
        let target_name = env.get_field(&target, "name", "Ljava/lang/String;")?.l()?;
        env.call_method(
            &intent,
            "setClassName",
            "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;",
            &[
                JValue::Object(&target_package),
                JValue::Object(&target_name),
            ],
        )?;
        env.call_method(
            &intent,
            "addFlags",
            "(I)Landroid/content/Intent;",
            &[JValue::Int(GRANT_READ)],
        )?;
        let return_result = env.new_string("android.intent.extra.RETURN_RESULT")?;
        env.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Z)Landroid/content/Intent;",
            &[JValue::Object(&return_result), JValue::Bool(1)],
        )?;
        let result: ActivityResult = Box::pin(activity::start_for_result(env, &intent));
        Ok(Some(result))
    })
    .map_err(|_| "install")?
    .ok_or("install")?;
    let result = started.await.map_err(|_| "install")?;
    if matches!(result.code, activity::RESULT_OK | activity::RESULT_CANCELED) {
        Ok(())
    } else {
        Err("install")
    }
}

/// Uses Android's TLS and networking policies, with a fixed buffer and the
/// public download endpoint only. This always runs off the JS and Android UI threads.
pub(super) fn download(out: &mut File, release: &Release, job: &Job) -> Outcome<()> {
    nsh::with_env(|env| {
        let url = env.new_string(release.url.as_str())?;
        let url = env.new_object(
            "java/net/URL",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&url)],
        )?;
        let connection = env
            .call_method(url, "openConnection", "()Ljava/net/URLConnection;", &[])?
            .l()?;
        let connection_ref = env.new_global_ref(&connection)?;
        {
            let mut active = job
                .connection
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if job.cancelled() {
                return Ok(Err("cancelled"));
            }
            *active = Some(connection_ref);
        }
        let outcome = stream(env, &connection, out, release, job);
        let _ = job
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        // Java forbids most JNI calls with a pending IOException. Clear it
        // before disconnecting so cancellation and failures release the socket.
        if env.exception_check()? {
            env.exception_clear()?;
        }
        let _ = env.call_method(connection, "disconnect", "()V", &[]);
        outcome
    })
    .map_err(|_| "download")?
}

pub(super) fn disconnect(connection: &GlobalRef) {
    let _ = nsh::with_env(|env| {
        env.call_method(connection.as_obj(), "disconnect", "()V", &[])
            .map(|_| ())
    });
}

fn stream(
    env: &mut JNIEnv<'_>,
    connection: &JObject<'_>,
    out: &mut File,
    release: &Release,
    job: &Job,
) -> JavaResult<Outcome<()>> {
    let started = Instant::now();
    env.call_method(
        connection,
        "setInstanceFollowRedirects",
        "(Z)V",
        &[JValue::Bool(0)],
    )?;
    env.call_method(connection, "setUseCaches", "(Z)V", &[JValue::Bool(0)])?;
    env.call_method(
        connection,
        "setConnectTimeout",
        "(I)V",
        &[JValue::Int(15000)],
    )?;
    env.call_method(connection, "setReadTimeout", "(I)V", &[JValue::Int(5000)])?;
    for (name, value) in [("Accept", APK_TYPE), ("Accept-Encoding", "identity")] {
        let name = env.new_string(name)?;
        let value = env.new_string(value)?;
        env.call_method(
            connection,
            "setRequestProperty",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[JValue::Object(&name), JValue::Object(&value)],
        )?;
    }
    if job.cancelled() {
        return Ok(Err("cancelled"));
    }
    match env
        .call_method(connection, "getResponseCode", "()I", &[])?
        .i()?
    {
        200 => {}
        404 | 410 => return Ok(Err("retired")),
        _ => return Ok(Err("download")),
    }
    let size = env
        .call_method(connection, "getContentLengthLong", "()J", &[])?
        .j()?;
    if size >= 0 && u64::try_from(size) != Ok(release.size) {
        return Ok(Err("integrity"));
    }
    let input = env
        .call_method(connection, "getInputStream", "()Ljava/io/InputStream;", &[])?
        .l()?;
    let buffer = env
        .new_byte_array(i32::try_from(CHUNK_SIZE).map_err(|_| JavaError::NullPtr("chunk size"))?)?;
    let mut verification = Verification::new(release);
    let mut scratch = vec![0i8; CHUNK_SIZE];
    let mut bytes = vec![0u8; CHUNK_SIZE];
    loop {
        if job.cancelled() {
            return Ok(Err("cancelled"));
        }
        if started.elapsed() > Duration::from_secs(600) {
            return Ok(Err("download"));
        }
        let count = env
            .call_method(&input, "read", "([B)I", &[JValue::Object(&buffer)])?
            .i()?;
        if count < 0 {
            break;
        }
        if job.cancelled() {
            return Ok(Err("cancelled"));
        }
        let Ok(count) = usize::try_from(count) else {
            return Ok(Err("download"));
        };
        env.get_byte_array_region(&buffer, 0, &mut scratch[..count])?;
        for (byte, signed) in bytes[..count].iter_mut().zip(&scratch[..count]) {
            *byte = signed.to_ne_bytes()[0];
        }
        let chunk = &bytes[..count];
        let received = match verification.accept(chunk) {
            Ok(received) => received,
            Err(error) => return Ok(Err(error)),
        };
        if out.write_all(chunk).is_err() {
            return Ok(Err("download"));
        }
        job.received.store(received, Ordering::Relaxed);
    }
    env.call_method(input, "close", "()V", &[])?;
    job.verifying.store(true, Ordering::Relaxed);
    Ok(verification.finish())
}
