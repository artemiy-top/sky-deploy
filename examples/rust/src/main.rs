use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;

fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(8080);
    let listener = TcpListener::bind(("0.0.0.0", port)).expect("bind");
    println!("rust example listening on {port}");
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                thread::spawn(move || serve(stream));
            }
            Err(error) => eprintln!("connection failed: {error}"),
        }
    }
}

fn serve(mut stream: TcpStream) {
    let mut buffer = [0u8; 4096];
    let _ = stream.read(&mut buffer);
    let (status, body) = if request_path(&buffer) == "/" {
        ("200 OK", "hello from rust")
    } else {
        ("404 Not Found", "not found")
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}

fn request_path(buffer: &[u8]) -> String {
    let text = String::from_utf8_lossy(buffer);
    text.split_whitespace().nth(1).unwrap_or("/").to_string()
}