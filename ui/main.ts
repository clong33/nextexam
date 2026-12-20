import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { save } from '@tauri-apps/plugin-dialog';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './style.css';

GlobalWorkerOptions.workerSrc = workerUrl;

type User = { name: string; role: 'admin' | 'student'; token: string };
type Exam = { id: number; title: string; opens: number; closes: number; duration: number;
  deadline: number | null; received: string | null };
type Attempt = { title: string; deadline: number; server_time: number; received: string | null };
type Draft = { deadline: number; answers: string };
type Submission = { student: string; received: string };
type Active = {
  exam: Exam; deadline: number; cutoff: number; identity: string; answers: string;
  locked: boolean; busy: boolean; doc: PDFDocumentProxy | null; page: number;
  saveChain: Promise<void>; timer: number | null; autosave: number | null; debounce: number | null;
  cleanup?: () => void;
};

const app = document.querySelector<HTMLDivElement>('#app')!;
let url = localStorage.getItem('service') || 'http://127.0.0.1:8765';
let user: User | null = null;
let active: Active | null = null;
let notification = '';
let closing = false;
let sidebarCollapsed = localStorage.getItem('sidebar-collapsed') === 'true';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}
function button(label: string, action: () => void | Promise<void>, kind = '') {
  const element = node('button', `button ${kind}`, label);
  element.type = 'button';
  element.addEventListener('click', () => void run(action));
  return element;
}
function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }
async function run(action: () => void | Promise<void>) {
  try { await action(); }
  catch (error) {
    notification = errorMessage(error);
    const banner = document.querySelector<HTMLDivElement>('#notice');
    if (banner) { banner.textContent = notification; banner.hidden = false; }
  }
}
async function api<T>(action: string, data: Record<string, unknown> = {}): Promise<T> {
  return invoke<T>('api_call', { url, token: user?.token || '', action, data });
}
function layout(section: string) {
  app.replaceChildren();
  const shell = node('div', 'shell');
  shell.classList.toggle('sidebar-collapsed', sidebarCollapsed);
  const sidebar = node('aside', 'sidebar');
  const sideTop = node('div', 'side-top');
  sideTop.append(node('div', 'brand', 'NEXT / EXAM'));
  const toggle = button(sidebarCollapsed ? '>' : '<', () => {
    sidebarCollapsed = !sidebarCollapsed;
    localStorage.setItem('sidebar-collapsed', String(sidebarCollapsed));
    shell.classList.toggle('sidebar-collapsed', sidebarCollapsed);
    toggle.textContent = sidebarCollapsed ? '>' : '<';
    toggle.setAttribute('aria-label', sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation');
    toggle.title = toggle.getAttribute('aria-label')!;
    toggle.setAttribute('aria-expanded', String(!sidebarCollapsed));
  }, 'sidebar-toggle');
  toggle.setAttribute('aria-label', sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation');
  toggle.setAttribute('aria-expanded', String(!sidebarCollapsed));
  toggle.title = toggle.getAttribute('aria-label')!;
  sideTop.append(toggle);
  sidebar.append(sideTop, node('div', 'side-caption', 'A QUIET PLACE TO THINK'));
  if (user) {
    sidebar.append(button('Exam library', home, 'nav'), button('Sign out', signOut, 'nav'));
  }
  sidebar.append(node('div', 'side-footer', user ? `${user.name} · ${user.role}` : 'SECURE EXAM WORKSPACE'));
  const content = node('main', 'content');
  const heading = node('header', 'heading');
  heading.append(node('span', 'eyebrow', section.toUpperCase()),
    node('span', 'heading-date', new Date().toLocaleDateString(undefined, { dateStyle: 'long' })));
  const banner = node('div', 'notice', notification);
  banner.id = 'notice';
  banner.hidden = !notification;
  content.append(heading, banner);
  shell.append(sidebar, content);
  app.append(shell);
  return content;
}
function field(label: string, type = 'text', value = '') {
  const wrapper = node('label', 'field');
  wrapper.append(node('span', 'field-label', label));
  const input = node('input');
  input.type = type;
  input.value = value;
  wrapper.append(input);
  return { wrapper, input };
}
function title(parent: HTMLElement, eyebrow: string, heading: string, description: string) {
  parent.append(node('p', 'section-index', eyebrow), node('h1', '', heading), node('p', 'lede', description));
}
function clock(seconds: number) {
  const n = Math.max(0, Math.ceil(seconds));
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

function login() {
  user = null;
  const root = layout('Access');
  title(root, '01 / ACCESS', 'Enter your workspace.', 'Sign in to see the published exams.');
  const form = node('form', 'form-card narrow');
  const address = field('SERVICE ADDRESS', 'url', url);
  const name = field('USERNAME');
  const password = field('PASSWORD', 'password');
  form.append(address.wrapper, name.wrapper, password.wrapper);
  form.append(button('Sign in →', async () => {
    url = address.input.value.trim().replace(/\/$/, '');
    const result = await api<User>('login', { name: name.input.value, password: password.input.value });
    user = result;
    localStorage.setItem('service', url);
    notification = '';
    await home();
  }, 'primary'));
  form.addEventListener('submit', e => { e.preventDefault(); (form.querySelector('button') as HTMLButtonElement).click(); });
  root.append(form);
}

async function leave() {
  const session = active;
  if (!session) return;
  if (session.busy) throw new Error('Wait for the submission response before leaving this exam.');
  if (session.debounce !== null) clearTimeout(session.debounce);
  await persist(session);
  if (session.timer !== null) clearInterval(session.timer);
  if (session.autosave !== null) clearInterval(session.autosave);
  session.cleanup?.();
  await session.doc?.destroy();
  active = null;
}
async function signOut() {
  await leave();
  try { await api('logout'); } catch { /* Still clear the local session when offline. */ }
  login();
}
async function home() {
  if (active) await persist(active);
  const exams = await api<Exam[]>('list');
  await leave();
  const root = layout('Library');
  title(root, '02 / LIBRARY', user?.role === 'admin' ? 'Exam administration.' : 'Your exam desk.',
    user?.role === 'admin' ? 'Publish a question paper and collect responses.' : 'All published exams appear here.');
  if (user?.role === 'admin') {
    const actions = node('div', 'actions');
    actions.append(button('Upload PDF exam', upload, 'primary'), button('Add student', addStudent));
    root.append(actions);
  }
  const list = node('div', 'exam-list');
  if (!exams.length) list.append(node('p', 'empty', 'No exams available yet.'));
  for (const exam of exams) {
    const status = exam.received ? 'SUBMITTED' : exam.deadline ? 'IN PROGRESS' :
      Date.now() / 1000 < exam.opens ? 'UPCOMING' :
      Date.now() / 1000 >= exam.closes ? 'CLOSED' : 'AVAILABLE';
    const row = node('article', 'exam-row');
    const info = node('div');
    info.append(node('div', 'row-index', `EXAM ${String(exam.id).padStart(3, '0')} / ${status}`),
      node('h2', '', exam.title),
      node('p', 'row-detail', `${exam.duration} minutes · Closes ${new Date(exam.closes * 1000).toLocaleString()}`));
    row.append(info, button(user?.role === 'admin' ? 'View submissions →' : 'Open exam →',
      () => user?.role === 'admin' ? review(exam) : start(exam), 'outline'));
    list.append(row);
  }
  root.append(list);
}

function addStudent() {
  const root = layout('Students');
  title(root, '03 / ENROLLMENT', 'Add a student.', 'Create an account so the student can access published exams.');
  const form = node('form', 'form-card narrow');
  const name = field('USERNAME');
  const password = field('PASSWORD (12+ CHARACTERS)', 'password');
  form.append(name.wrapper, password.wrapper);
  form.append(button('Create account', async () => {
    await api('account', { name: name.input.value, password: password.input.value });
    await home();
  }, 'primary'));
  form.addEventListener('submit', e => { e.preventDefault(); (form.querySelector('button') as HTMLButtonElement).click(); });
  root.append(form);
}
function encodeFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function upload() {
  const root = layout('Publish');
  title(root, '03 / PUBLISH', 'Set the paper.', 'Upload a PDF for all students and set the clock.');
  const form = node('form', 'form-card');
  const examTitle = field('EXAM TITLE');
  const pdf = field('QUESTION PAPER (PDF)', 'file');
  pdf.input.accept = '.pdf,application/pdf';
  const duration = field('DURATION / MINUTES', 'number', '60');
  const opens = field('OPENS / LOCAL TIME', 'datetime-local');
  const closes = field('CLOSES / LOCAL TIME', 'datetime-local');
  form.append(examTitle.wrapper, pdf.wrapper, duration.wrapper, opens.wrapper, closes.wrapper);
  form.append(button('Publish exam →', async () => {
    const file = pdf.input.files?.[0];
    if (!file || file.size > 16 * 1024 * 1024) throw new Error('Choose a PDF no larger than 16 MiB.');
    await api('upload', {
      title: examTitle.input.value, pdf: await encodeFile(file),
      duration: Number(duration.input.value),
      opens: new Date(opens.input.value).getTime() / 1000,
      closes: new Date(closes.input.value).getTime() / 1000
    });
    await home();
  }, 'primary'));
  form.addEventListener('submit', e => { e.preventDefault(); (form.querySelector('button') as HTMLButtonElement).click(); });
  root.append(form);
}

async function review(exam: Exam) {
  const rows = await api<Submission[]>('review', { id: exam.id });
  const root = layout('Submissions');
  title(root, '04 / RECEIPTS', exam.title, `${rows.length} submission${rows.length === 1 ? '' : 's'} received.`);
  root.append(button('← Back to library', home));
  const list = node('div', 'exam-list');
  for (const row of rows) {
    const item = node('article', 'exam-row');
    const info = node('div');
    info.append(node('h2', '', row.student), node('p', 'row-detail', row.received));
    item.append(info, button('Download .txt ↓', async () => {
      const result = await api<{ answers: string }>('download', { id: exam.id, student: row.student });
      const path = await save({ defaultPath: `exam-${exam.id}-${row.student}.txt`,
        filters: [{ name: 'Text', extensions: ['txt'] }] });
      if (path) await invoke('write_export', { path, answers: result.answers });
    }, 'outline'));
    list.append(item);
  }
  if (!rows.length) list.append(node('p', 'empty', 'No submissions yet.'));
  root.append(list);
}

function identity(exam: Exam) { return JSON.stringify([url, user!.name, exam.id]); }
function bytes(encoded: string) { return Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
async function persist(session: Active) {
  if (active !== session) return;
  const answers = session.answers;
  session.saveChain = session.saveChain.catch(() => {}).then(() =>
    invoke('save_draft', { identity: session.identity, deadline: session.deadline, answers }));
  await session.saveChain;
  const status = document.querySelector<HTMLDivElement>('#save-state');
  if (active === session && status) status.textContent = `Encrypted draft saved · ${new Date().toLocaleTimeString()}`;
}
async function submit(session: Active, expired = false) {
  if (active !== session || session.busy) return;
  if (!expired && !session.locked && !window.confirm('Submit your answer? This cannot be undone.')) return;
  session.busy = true;
  const editor = document.querySelector<HTMLTextAreaElement>('.editor');
  if (editor) editor.disabled = true;
  let result: { received: string };
  try {
    await persist(session);
    result = await api<{ received: string }>('submit', { id: session.exam.id, answers: session.answers });
  } catch (error) {
    notification = `Not submitted: ${errorMessage(error)}. Your encrypted draft is retained; retry promptly.`;
    const banner = document.querySelector<HTMLDivElement>('#notice');
    if (banner) { banner.hidden = false; banner.textContent = notification; }
    session.busy = false;
    if (editor && !session.locked && performance.now() < session.cutoff) editor.disabled = false;
    return;
  }
  if (session.timer !== null) clearInterval(session.timer);
  if (session.autosave !== null) clearInterval(session.autosave);
  await session.saveChain.catch(() => {});
  session.cleanup?.();
  await session.doc?.destroy();
  active = null;
  try { await invoke('remove_draft', { identity: session.identity }); }
  catch { /* Receipt is authoritative; a leftover encrypted copy can be cleaned up later. */ }
  notification = '';
  const root = layout('Receipt');
  title(root, '05 / RECEIVED', 'Answer submitted.', `The service received your answer at ${result.received}.`);
  root.append(button('Return to library →', home, 'primary'));
}

async function start(exam: Exam) {
  const attempt = await api<Attempt>('start', { id: exam.id });
  if (attempt.received) {
    notification = `Submitted at ${attempt.received}.`;
    await home();
    return;
  }
  const localId = identity(exam);
  const draft = await invoke<Draft | null>('load_draft', { identity: localId });
  if (draft && draft.deadline !== attempt.deadline) throw new Error('Draft belongs to a different attempt.');
  const remaining = Math.max(0, attempt.deadline - attempt.server_time);
  const cutoff = performance.now() + remaining * 1000;
  let doc: PDFDocumentProxy | null = null;
  if (remaining > 0) {
    const response = await api<{ pdf: string }>('pdf', { id: exam.id });
    doc = await getDocument({ data: bytes(response.pdf), isEvalSupported: false }).promise;
  }
  const current: Active = {
    exam, deadline: attempt.deadline, cutoff, identity: localId, answers: draft?.answers || '',
    locked: false, busy: false, doc, page: 1, saveChain: Promise.resolve(),
    timer: null, autosave: null, debounce: null
  };
  active = current;
  const root = layout('Attempt');
  const header = node('div', 'attempt-header');
  const info = node('div');
  info.append(node('p', 'section-index', `EXAM ${exam.id} / IN SESSION`), node('h1', '', exam.title));
  const timer = node('div', 'timer', clock((cutoff - performance.now()) / 1000));
  header.append(info, timer);
  root.append(header);
  const state = node('div', 'save-state', 'Encrypted draft ready');
  state.id = 'save-state';
  root.append(state);
  const workspace = node('div', 'workspace');
  const paper = node('section', 'panel paper');
  const toolbar = node('div', 'panel-toolbar');
  toolbar.append(node('span', 'panel-name', 'QUESTION PAPER'));
  const paging = node('div', 'paging');
  const pageText = node('span');
  paging.append(button('←', () => showPage(current.page - 1)), pageText,
    button('→', () => showPage(current.page + 1)));
  const zoomControls = node('div', 'zoom-controls');
  const zoomLabel = node('span', 'zoom-label', 'Fit');
  zoomControls.append(
    button('−', () => changeZoom(-1), 'compact'),
    zoomLabel,
    button('+', () => changeZoom(1), 'compact'),
    button('Fit', () => { zoom = null; return showPage(current.page); }, 'compact')
  );
  toolbar.append(paging, zoomControls);
  const canvasWrap = node('div', 'pdf-scroll');
  const canvas = node('canvas', 'pdf-canvas');
  canvasWrap.append(canvas);
  paper.append(toolbar, canvasWrap);
  const divider = node('div', 'pane-divider');
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  divider.setAttribute('aria-label', 'Resize question paper and answer editor');
  divider.title = 'Drag or use arrow keys to resize panes. Double-click to reset.';
  divider.tabIndex = 0;
  const writing = node('section', 'panel writing');
  const editor = node('textarea', 'editor');
  editor.value = current.answers;
  editor.placeholder = 'Begin your response here...';
  editor.spellcheck = true;
  writing.append(node('div', 'panel-toolbar', 'YOUR ANSWERS / PLAIN TEXT'), editor);
  const controls = node('div', 'editor-controls');
  controls.append(button('Save & return', home), button('Submit final answer →', () => submit(current), 'primary'));
  writing.append(controls);
  workspace.append(paper, divider, writing);
  root.append(workspace);

  let splitPercent = 50;
  let dragging = false;
  function setSplit(percent: number) {
    const available = workspace.clientWidth - divider.offsetWidth;
    if (available <= 0) return;
    const minimum = Math.min(45, 190 / available * 100);
    splitPercent = Math.max(minimum, Math.min(100 - minimum, percent));
    workspace.style.setProperty('--paper-width', `${available * splitPercent / 100}px`);
    divider.setAttribute('aria-valuemin', String(Math.round(minimum)));
    divider.setAttribute('aria-valuemax', String(Math.round(100 - minimum)));
    divider.setAttribute('aria-valuenow', String(Math.round(splitPercent)));
    divider.setAttribute('aria-valuetext', `Question paper ${Math.round(splitPercent)}%, answers ${Math.round(100 - splitPercent)}%`);
  }
  setSplit(50);
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragging = true;
    divider.focus();
    divider.setPointerCapture(event.pointerId);
    divider.classList.add('dragging');
    event.preventDefault();
  });
  divider.addEventListener('pointermove', event => {
    if (!dragging) return;
    const rect = workspace.getBoundingClientRect();
    setSplit((event.clientX - rect.left) / (rect.width - divider.offsetWidth) * 100);
  });
  function stopDragging(event: PointerEvent) {
    dragging = false;
    divider.classList.remove('dragging');
    if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
  }
  divider.addEventListener('pointerup', stopDragging);
  divider.addEventListener('pointercancel', stopDragging);
  divider.addEventListener('dblclick', () => setSplit(50));
  divider.addEventListener('keydown', event => {
    const next = event.key === 'ArrowLeft' ? splitPercent - 5 :
      event.key === 'ArrowRight' ? splitPercent + 5 :
      event.key === 'Home' ? 0 : event.key === 'End' ? 100 : null;
    if (next === null) return;
    event.preventDefault();
    setSplit(next);
  });

  const zoomLevels = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
  let zoom: number | null = null;
  let pageWidth = 612;
  let renderTask: RenderTask | null = null;
  let renderId = 0;
  let resizeTimer: number | null = null;
  function fitScale() {
    return Math.min(3, Math.max(0.2, (canvasWrap.clientWidth - 32) / pageWidth));
  }
  async function changeZoom(direction: -1 | 1) {
    const scale = zoom ?? fitScale();
    zoom = direction > 0
      ? zoomLevels.find(level => level > scale + 0.01) ?? zoomLevels[zoomLevels.length - 1]
      : [...zoomLevels].reverse().find(level => level < scale - 0.01) ?? zoomLevels[0];
    await showPage(current.page);
  }
  async function showPage(page: number) {
    if (active !== current || !current.doc || page < 1 || page > current.doc.numPages) return;
    const generation = ++renderId;
    const previous = renderTask;
    if (previous) {
      previous.cancel();
      try { await previous.promise; } catch { /* A superseded render was cancelled. */ }
    }
    if (generation !== renderId || active !== current || current.locked || !current.doc) return;
    current.page = page;
    pageText.textContent = `${page} / ${current.doc.numPages}`;
    const pdfPage = await current.doc.getPage(page);
    if (generation !== renderId || active !== current || current.locked) return;
    pageWidth = pdfPage.getViewport({ scale: 1 }).width;
    const scale = zoom ?? fitScale();
    const viewport = pdfPage.getViewport({ scale });
    zoomLabel.textContent = zoom === null ? `Fit ${Math.round(scale * 100)}%` : `${Math.round(scale * 100)}%`;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    const context = canvas.getContext('2d')!;
    const task = pdfPage.render({ canvasContext: context, viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
    renderTask = task;
    try { await task.promise; }
    catch (error) {
      if (generation === renderId && active === current && !current.locked) throw error;
    } finally {
      if (renderTask === task) renderTask = null;
    }
  }
  const workspaceObserver = new ResizeObserver(() => setSplit(splitPercent));
  workspaceObserver.observe(workspace);
  const paperObserver = new ResizeObserver(() => {
    if (zoom !== null || current.locked || active !== current || !current.doc) return;
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => void run(() => showPage(current.page)), 120);
  });
  paperObserver.observe(canvasWrap);
  current.cleanup = () => {
    workspaceObserver.disconnect();
    paperObserver.disconnect();
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    renderId++;
    renderTask?.cancel();
  };
  if (doc) await showPage(1);
  else paper.replaceChildren(node('p', 'empty', 'Reading period ended. Your draft remains available for submission.'));
  editor.addEventListener('input', () => {
    current.answers = editor.value;
    state.textContent = 'Unsaved changes';
    if (current.debounce !== null) clearTimeout(current.debounce);
    current.debounce = window.setTimeout(() => void run(() => persist(current)), 600);
  });
  await persist(current);
  current.timer = window.setInterval(() => {
    if (active !== current) return;
    const seconds = (current.cutoff - performance.now()) / 1000;
    timer.textContent = clock(seconds);
    if (seconds <= 0 && !current.locked) {
      current.locked = true;
      editor.disabled = true;
      current.cleanup?.();
      void current.doc?.destroy();
      current.doc = null;
      paper.replaceChildren(node('p', 'empty', 'Time is up. The question paper is closed.'));
      void run(() => submit(current, true));
    }
  }, 250);
  current.autosave = window.setInterval(() => {
    if (active === current) void run(() => persist(current));
  }, 10000);
}

if ('__TAURI_INTERNALS__' in window) {
  void getCurrentWindow().onCloseRequested(event => {
    if (!active || closing) return;
    event.preventDefault();
    void run(async () => {
      await persist(active!);
      closing = true;
      await getCurrentWindow().close();
    });
  });
}
login();
