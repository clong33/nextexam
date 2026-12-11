# NextExam

A native Windows/macOS test-taking application. The desktop UI uses Tk, not a browser. One shared Python service stores accounts, tests and submitted answers in SQLite. The Python runtime for source installs should be 3.11 or later with Tk and SQLite.

## Try the full workflow on one computer

**Packaged Windows build (no Python needed):** From a PowerShell window in the project folder, run `.\dist\NextExamService.exe --admin teacher` once, then `.\dist\NextExamService.exe`. Leave this window running and open `.\dist\NextExam.exe`. Keep using the same working directory so the service finds its database. To rebuild the service executable: `python -m PyInstaller --noconfirm --onefile --name NextExamService service.py`.

Run these from the project directory in a terminal (`python3` in place of `python` on macOS). Use the same working directory for both service commands.

```
python service.py --admin teacher
python service.py
```

Choose a password of at least 12 characters when prompted. Leave the service running. In another terminal run `python desktop.py`, or open the packaged NextExam executable. Sign in at the default address `http://127.0.0.1:8765`.

1. As teacher, use **Add student account**; share its username and password privately. Choose **Create test**, add prompts, and save a draft or publish. Published tests are visible to all provisioned students and cannot be edited.
2. Sign out, sign in as the student, choose a test, and type in the multiline answer fields. Changes save on this computer. An already-open test stays editable during a network outage. Signing in, reopening a test and submitting require connectivity.
3. Submit and confirm. The app shows a receipt from the service; retrying identical answers after a lost response returns the original receipt. Different answers cannot overwrite a submission.
4. As teacher, open the published test and select a student to review their answers.

## Separate computers

Host **one** service, not one per student. The bundled development server listens on loopback only. For a rollout, initialize the database first using the admin command, then run `service:app` with a production WSGI host behind an HTTPS reverse proxy. Set `NEXTEXAM_DB` to the same absolute persistent database path for setup and hosting. Configure TLS, login rate limits, access-controlled backups and monitoring before allowing internet access. No hosted endpoint is included. Enter the shared HTTPS service address at sign-in on each computer. Non-loopback HTTP is rejected.

Sessions expire after 24 hours. If one expires, leave your draft on disk, sign in again and reopen the test. Drafts are scoped to the service, username and test under the OS user's `.nextexam` directory; they are not encrypted. Use separate OS profiles on shared machines. Drafts do not sync between devices. The service limits each request to 8 MiB.

## Package the desktop client

On the target OS, from the project folder:

```
python -m pip install pyinstaller
```

Windows: `python -m PyInstaller --noconfirm --windowed --onefile --name NextExam desktop.py` produces `dist/NextExam.exe`.

macOS: `python3 -m PyInstaller --noconfirm --windowed --onedir --name NextExam desktop.py` produces `dist/NextExam.app`. Copy the app to Applications. Build and validate on each target architecture. Sign the Windows executable and sign/notarize the Mac bundle before public distribution. The client bundle does not include the service.

## Tests

`python -m unittest -v test_nextexam` runs HTTP integration tests plus a native-widget draft/reconnect/submission test. Requires a graphical session. Tests use temporary databases and OS-assigned loopback ports; no persistent test accounts are created.