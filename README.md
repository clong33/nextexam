# NextExam — Tauri desktop and Rust service

NextExam is a Windows desktop exam prototype built with Tauri and Rust. Professors publish a PDF and set an availability window and duration. Every student account can see every published exam, including exams uploaded before that account was created. Students read the PDF beside a plain-text editor during an open attempt. The app encrypts a local answer draft with Windows DPAPI on edits and at least every 10 seconds while an attempt is open, then locks editing and attempts submission when time expires. Administrators can download received `.txt` answers. Neither the desktop executable nor the service requires Python.

**This is not a lockdown or production-certified high-stakes exam solution.** A student can switch apps or manipulate an untrusted computer. The five-minute submission grace period helps brief network outages but cannot prove when text was written.

## Development on Windows

Install Node.js 24 (the version in `.nvmrc`; with nvm-windows, run `nvm install 24` then `nvm use 24`), Rust with the MSVC toolchain, Visual Studio C++ Build Tools (including the Windows SDK), and WebView2. `node --version` should report `v24.x` before running `npm install`; npm rejects other Node major versions for this project. The installed `link.exe` must be the Microsoft linker, not Git for Windows' `link.exe`. Then from the repository root:

```powershell
npm install
cargo run --manifest-path server/Cargo.toml -- --admin teacher
cargo run --manifest-path server/Cargo.toml
```

Leave the service running. In a second terminal:

```powershell
npm run tauri dev
```

Sign in at `http://127.0.0.1:8765`. As teacher, create student accounts and publish a PDF with an opening/closing time and a duration. As a student, select any published exam, start it during its availability window, write an answer, and submit. In the exam workspace, use `+`, `-`, or **Fit** to zoom the PDF, collapse the left navigation to gain space, and drag the divider between the PDF and answer editor (or focus it and use the arrow keys) to adjust their widths. Exams are listed for all students, but the PDF is only available after starting an attempt and before the deadline. The service fixes the attempt deadline when it first starts; reopening cannot extend it. The teacher can download submissions individually from the exam list.

Run `npm run build`, `cargo test --manifest-path server/Cargo.toml`, and `cargo check --manifest-path src-tauri/Cargo.toml` before distributing. `npm run tauri build` builds the Windows installer. The Rust service is a separate process: `cargo build --release --manifest-path server/Cargo.toml` produces its executable under `server/target/release`.

## Hosting and storage

Host one Rust service for all students. It listens on loopback at port 8765; place it behind an HTTPS reverse proxy on EC2. Point `NEXTEXAM_DB` and `NEXTEXAM_FILES` at absolute paths on persistent, access-controlled, backed-up EBS storage. Set the same paths for account initialization and for the running service. The SQLite database stores accounts, published exams, attempt deadlines, and submission receipts; private PDFs and UTF-8 answers live in the files directory. Do not expose that directory through the reverse proxy. Use TLS, login rate limits, request-size limits (24 MiB), monitoring, and tested database/file backups before internet exposure.

The Rust service uses the same database tables and password hashing parameters as the previous Python prototype; existing accounts and published PDF exams can be read using the same DB and files directory. Previously assigned exams become visible to all students without changing or deleting stored assignment records. Legacy Python drafts are **not** imported into the new client: the Tauri app uses a different local draft filename. Finish or manually preserve any in-progress legacy drafts before switching clients. Keep `nextexam.sqlite3` and `nextexam-files/` together when moving the service; they contain live exam data, not disposable build artifacts.

Drafts are tied to the current Windows account by DPAPI. A lost Windows profile cannot decrypt them. A submission receipt is authoritative; identical retries return the original receipt. After a failed upload, the encrypted draft stays on that computer so the student can retry during the grace period or contact an administrator. No cloud storage provider is required for the MVP.
