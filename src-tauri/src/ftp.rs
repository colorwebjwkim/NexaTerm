use crate::{models::Profile, sftp::remote_path};
use std::{net::SocketAddr, time::Duration};
use suppaftp::{
    FtpError, Mode, Status,
    list::{File, ListParser},
    tokio::AsyncFtpStream,
    types::FileType,
};
use tokio::{io::AsyncReadExt, net::TcpStream, sync::Mutex, time::timeout};
use zeroize::Zeroizing;

pub const IO_TIMEOUT: Duration = Duration::from_secs(20);
const LIST_BYTES: u64 = 8 * 1024 * 1024;

pub enum ConnectError {
    AuthenticationRejected,
    Unavailable,
}

pub struct Session {
    endpoint: SocketAddr,
    username: String,
    password: Zeroizing<String>,
    home: String,
    stream: Mutex<Option<AsyncFtpStream>>,
    transfer: Mutex<()>,
}

impl Session {
    pub async fn connect(
        profile: Profile,
        password: Zeroizing<String>,
    ) -> Result<Self, ConnectError> {
        let socket = timeout(
            IO_TIMEOUT,
            TcpStream::connect((profile.host.trim_matches(['[', ']']), profile.port)),
        )
        .await
        .map_err(|_| ConnectError::Unavailable)?
        .map_err(|_| ConnectError::Unavailable)?;
        let endpoint = socket.peer_addr().map_err(|_| ConnectError::Unavailable)?;
        let (stream, home) = timeout(IO_TIMEOUT, async {
            let mut stream = login(socket, endpoint, &profile.username, &password).await?;
            let home = stream.pwd().await.map_err(|_| ConnectError::Unavailable)?;
            if !home.starts_with('/') || remote_path(&home).is_err() {
                return Err(ConnectError::Unavailable);
            }
            Ok((stream, home))
        })
        .await
        .map_err(|_| ConnectError::Unavailable)??;
        Ok(Self {
            endpoint,
            username: profile.username,
            password,
            home,
            stream: Mutex::new(Some(stream)),
            transfer: Mutex::new(()),
        })
    }

    pub async fn reset(&self) {
        self.stream.lock().await.take();
    }

    pub async fn lock_transfer(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.transfer.lock().await
    }

    pub async fn request<T>(
        &self,
        operation: impl AsyncFnOnce(&mut AsyncFtpStream) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_stream(async |stream| {
            timeout(IO_TIMEOUT, operation(stream))
                .await
                .map_err(|_| "FTP 서버 응답 시간 초과")?
        })
        .await
    }

    pub async fn with_stream<T>(
        &self,
        operation: impl AsyncFnOnce(&mut AsyncFtpStream) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut slot = self.stream.lock().await;
        let mut stream = match slot.take() {
            Some(stream) => stream,
            None => timeout(IO_TIMEOUT, async {
                let socket = TcpStream::connect(self.endpoint)
                    .await
                    .map_err(|_| ConnectError::Unavailable)?;
                login(socket, self.endpoint, &self.username, &self.password).await
            })
            .await
            .map_err(|_| "FTP 재연결 시간 초과")?
            .map_err(|_| "FTP 재연결 실패")?,
        };
        let result = operation(&mut stream).await;
        // An interrupted operation may leave a reply pending. Drop that control
        // connection before issuing another command, including temporary file cleanup.
        if result.is_ok() {
            *slot = Some(stream);
        }
        result
    }

    pub async fn canonicalize(&self, path: &str) -> Result<String, String> {
        remote_path(path)?;
        let path = if matches!(path, "." | "") {
            self.home.clone()
        } else if path.starts_with('/') {
            path.to_string()
        } else {
            format!("{}/{}", self.home.trim_end_matches('/'), path)
        };
        self.request(async |stream| {
            stream.cwd(&path).await.map_err(|_| "FTP 폴더 열기 실패")?;
            let path = stream.pwd().await.map_err(|_| "FTP 현재 폴더 확인 실패")?;
            remote_path(&path)?;
            if !path.starts_with('/') {
                return Err("FTP 서버가 절대 경로를 반환하지 않았습니다".into());
            }
            Ok(path)
        })
        .await
    }

    pub async fn list(&self, path: &str) -> Result<Vec<File>, String> {
        remote_path(path)?;
        self.request(async |stream| {
            stream.cwd(path).await.map_err(|_| "FTP 폴더 열기 실패")?;
            let (listing, machine) = match list_bytes(stream, "MLSD").await {
                Ok(bytes) => (bytes, true),
                Err(FtpError::UnexpectedResponse(reply))
                    if matches!(reply.status as u16, 500..=504) =>
                {
                    (
                        list_bytes(stream, "LIST")
                            .await
                            .map_err(|_| "FTP 목록 읽기 실패")?,
                        false,
                    )
                }
                Err(_) => return Err("FTP 목록 읽기 실패".into()),
            };
            let listing =
                String::from_utf8(listing).map_err(|_| "FTP 목록이 UTF-8 형식이 아닙니다")?;
            let mut files = Vec::new();
            for line in listing.lines().filter(|line| !line.trim().is_empty()) {
                if !machine
                    && line
                        .strip_prefix("total ")
                        .is_some_and(|n| n.parse::<u64>().is_ok())
                {
                    continue;
                }
                let entry = if machine {
                    let kind = machine_type(line);
                    if matches!(kind.as_deref(), Some("cdir" | "pdir")) {
                        continue;
                    }
                    if !matches!(kind.as_deref(), Some("file" | "dir" | "link")) {
                        return Err("지원하지 않는 FTP 목록 항목 형식입니다".into());
                    }
                    ListParser::parse_mlsd(line)
                } else {
                    ListParser::parse_posix(line).or_else(|_| ListParser::parse_dos(line))
                }
                .map_err(|_| "FTP 목록 항목을 읽을 수 없습니다")?;
                if matches!(entry.name(), "." | "..") {
                    continue;
                }
                if files.len() >= 10_000 {
                    return Err("폴더 항목은 최대 10,000개까지 표시합니다".into());
                }
                files.push(entry);
            }
            Ok(files)
        })
        .await
    }

    pub async fn metadata(&self, parent: &str, name: &str) -> Result<Option<File>, String> {
        let path = format!("{}/{name}", parent.trim_end_matches('/'));
        remote_path(&path)?;
        let entry = self
            .request(async |stream| match stream.mlst(Some(&path)).await {
                Ok(line) => {
                    if !matches!(
                        machine_type(line.trim_start()).as_deref(),
                        Some("file" | "dir" | "link")
                    ) {
                        return Ok(None);
                    }
                    ListParser::parse_mlst(&line)
                        .map(Some)
                        .map_err(|_| "FTP 파일 정보를 읽을 수 없습니다".into())
                }
                Err(FtpError::UnexpectedResponse(reply))
                    if matches!(reply.status as u16, 500..=504 | 550) =>
                {
                    Ok(None)
                }
                Err(_) => Err("FTP 파일 정보 요청 실패".into()),
            })
            .await?;
        if entry.is_some() {
            return Ok(entry);
        }
        Ok(self
            .list(parent)
            .await?
            .into_iter()
            .filter(|entry| entry.name().eq_ignore_ascii_case(name))
            .max_by_key(|entry| entry.name() == name))
    }
}

fn machine_type(line: &str) -> Option<String> {
    let (facts, _) = line.split_once("; ")?;
    facts
        .split(';')
        .filter_map(|fact| fact.split_once('='))
        .find(|(name, _)| name.eq_ignore_ascii_case("type"))
        .map(|(_, kind)| kind.to_ascii_lowercase())
}

async fn login(
    socket: TcpStream,
    endpoint: SocketAddr,
    username: &str,
    password: &str,
) -> Result<AsyncFtpStream, ConnectError> {
    let mut stream = AsyncFtpStream::connect_with_stream(socket)
        .await
        .map_err(|_| ConnectError::Unavailable)?
        .passive_stream_builder(move |addr| {
            // Honor the server's passive port and only connect to the original peer.
            Box::pin(async move {
                TcpStream::connect(SocketAddr::new(endpoint.ip(), addr.port()))
                    .await
                    .map_err(FtpError::ConnectionError)
            })
        });
    if endpoint.is_ipv6() {
        stream.set_mode(Mode::ExtendedPassive);
    }
    stream.login(username, password).await.map_err(|error| {
        if matches!(error, FtpError::UnexpectedResponse(reply) if reply.status == Status::NotLoggedIn) {
            ConnectError::AuthenticationRejected
        } else {
            ConnectError::Unavailable
        }
    })?;
    stream
        .transfer_type(FileType::Binary)
        .await
        .map_err(|_| ConnectError::Unavailable)?;
    Ok(stream)
}

async fn list_bytes(stream: &mut AsyncFtpStream, command: &str) -> Result<Vec<u8>, FtpError> {
    let (_, mut data) = stream
        .custom_data_command(command, &[Status::AlreadyOpen, Status::AboutToSend])
        .await?;
    let mut bytes = Vec::new();
    (&mut data)
        .take(LIST_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(FtpError::ConnectionError)?;
    if bytes.len() as u64 > LIST_BYTES {
        return Err(FtpError::BadResponse);
    }
    data.finish().await?;
    Ok(bytes)
}
