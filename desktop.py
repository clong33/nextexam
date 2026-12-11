"""Native NextExam desktop client. Run with python desktop.py."""
import hashlib
import json
import os
from pathlib import Path
import tkinter as tk
from tkinter import ttk, messagebox
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Connection:
    def __init__(self, url):
        self.url = url.strip().rstrip('/')
        parts = urlsplit(self.url)
        if not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or not (parts.scheme == 'https' or (parts.scheme == 'http' and parts.hostname in ('127.0.0.1','localhost','::1'))):
            raise ValueError('Enter an HTTPS service address (HTTP is allowed only on localhost).')
        self.token = ''

    def call(self, action, **data):
        headers = {'Content-Type':'application/json'}
        if self.token:
            headers['Authorization'] = 'Bearer '+self.token
        req = Request(self.url+'/'+action,data=json.dumps(data).encode(),headers=headers)
        try:
            with build_opener(NoRedirect()).open(req,timeout=6) as res:
                return json.load(res)
        except HTTPError as e:
            try:
                msg = json.load(e)['error']
            except (ValueError,KeyError):
                msg = f'Service returned HTTP {e.code}.'
            raise ValueError(msg) from e
        except (URLError,OSError,ValueError) as e:
            raise ValueError('Cannot reach the NextExam service. Check the address and connection, then retry.') from e


class Desktop:
    def __init__(self, root, storage=None):
        self.root = root
        self.storage = Path(storage or Path.home()/'.nextexam')
        self.storage.mkdir(mode=0o700,parents=True,exist_ok=True)
        root.title('NextExam')
        root.geometry('850x700')
        root.minsize(560,420)
        root.report_callback_exception = lambda typ,err,tb: messagebox.showerror('NextExam',str(err),parent=root)
        self.login()

    def page(self,title):
        for w in self.root.winfo_children(): w.destroy()
        bar = ttk.Frame(self.root,padding=(22,12)); bar.pack(fill='x')
        ttk.Label(bar,text='NextExam',font=('TkDefaultFont',16,'bold')).pack(side='left')
        if getattr(self,'user',None):
            ttk.Button(bar,text='Sign out',command=self.logout).pack(side='right')
            ttk.Label(bar,text=self.user['name'],padding=8).pack(side='right')
        ttk.Separator(self.root).pack(fill='x')
        shell = ttk.Frame(self.root); shell.pack(fill='both',expand=True)
        canvas = tk.Canvas(shell,highlightthickness=0)
        scroll = ttk.Scrollbar(shell,command=canvas.yview); scroll.pack(side='right',fill='y')
        canvas.configure(yscrollcommand=scroll.set); canvas.pack(fill='both',expand=True)
        self.body = ttk.Frame(canvas,padding=(24,16)); win = canvas.create_window(0,0,anchor='nw',window=self.body)
        self.body.bind('<Configure>',lambda e: canvas.configure(scrollregion=canvas.bbox('all')))
        canvas.bind('<Configure>',lambda e: canvas.itemconfigure(win,width=e.width))
        self.label(title,True)

    def label(self,text,bold=False):
        ttk.Label(self.body,text=text,wraplength=500,font=('TkDefaultFont',14 if bold else 11,'bold' if bold else 'normal')).pack(anchor='w',pady=6)

    def field(self,label,value='',secret=False):
        self.label(label); box = ttk.Entry(self.body,show='•' if secret else '')
        box.insert(0,value); box.pack(fill='x',ipady=4); return box

    def button(self,label,fn):
        ttk.Button(self.body,text=label,command=fn).pack(anchor='w',pady=4)

    def login(self):
        self.user = None; self.page('Sign in')
        config = self.storage/'service.txt'
        url = self.field('Service address',config.read_text() if config.exists() else 'http://127.0.0.1:8765')
        name = self.field('Username'); pw = self.field('Password',secret=True)
        def enter():
            self.api = Connection(url.get()); user = self.api.call('login',name=name.get(),password=pw.get())
            config.write_text(self.api.url); self.user = user; self.api.token = user['token']; self.home()
        self.button('Sign in',enter); pw.bind('<Return>',lambda _:enter()); name.focus_set()

    def logout(self):
        try: self.api.call('logout')
        except ValueError: pass
        self.api.token = ''; self.login()

    def home(self):
        tests = self.api.call('list'); admin = self.user['role']=='admin'
        self.page('Test library' if admin else 'My tests')
        if admin:
            self.button('Create test',lambda:self.edit(None,'',['']))
            self.button('Add student account',self.invite)
        self.button('Refresh list',self.home)
        if not tests: self.label('No tests available yet.')
        for t in tests:
            status = ('Published' if t['published'] else 'Draft') if admin else ('Submitted' if t['received'] else 'Available')
            self.button(f"{t['title']}  ·  {status}",lambda i=t['id']:self.open(i))

    def invite(self):
        self.page('Add student account'); name=self.field('Student username'); pw=self.field('Password (12 or more characters)',secret=True)
        def save():
            self.api.call('account',name=name.get(),password=pw.get()); messagebox.showinfo('NextExam','Account created. Share the credentials privately.'); self.home()
        self.button('Create account',save); self.button('Back',self.home)

    def edit(self,i,title,questions):
        self.page('Test editor'); title_box=self.field('Test name',title); rows=[]
        group=ttk.Frame(self.body); group.pack(fill='x')
        def add(q=''):
            box=tk.Text(group,height=3,wrap='word',undo=True); box.insert('1.0',q); box.pack(fill='x',pady=5); rows.append(box)
        for q in questions: add(q)
        def save(publish):
            if publish and not messagebox.askyesno('Publish test?','Students will see this test. Published questions cannot be changed.'): return
            self.api.call('save',id=i,title=title_box.get(),questions=[b.get('1.0','end-1c') for b in rows],publish=publish); self.home()
        self.button('Add question',add); self.button('Remove last question',lambda:rows.pop().destroy() if len(rows)>1 else None)
        self.button('Save draft',lambda:save(False)); self.button('Publish test',lambda:save(True)); self.button('Discard changes and go back',self.home)

    def open(self,i):
        exam=self.api.call('open',id=i)
        if self.user['role']=='admin':
            if not exam['published']: return self.edit(i,exam['title'],exam['questions'])
            results=self.api.call('review',id=i); self.page(exam['title']); self.button('Back to library',self.home)
            self.label(f'Submissions ({len(results)})',True)
            for r in results: self.button(r['student']+'  ·  '+r['received'],lambda row=r:self.review(i,exam,row))
            self.label('Questions',True)
            for n,q in enumerate(exam['questions'],1): self.label(f'{n}. {q}')
        elif exam['received']: self.review(i,exam,dict(student=self.user['name'],**exam))
        else: self.take(i,exam)

    def review(self,i,exam,row):
        self.page(exam['title']); self.label('Submitted by '+row['student']+'  ·  '+row['received'])
        self.button('Back',lambda:self.open(i) if self.user['role']=='admin' else self.home())
        for n,(q,a) in enumerate(zip(exam['questions'],row['answers']),1):
            self.label(f'{n}. {q}',True); self.label(a or '(No answer)')

    def draft_path(self,i):
        identity=json.dumps([self.api.url,self.user['name'],i]).encode()
        return self.storage/(hashlib.sha256(identity).hexdigest()+'.json')

    def take(self,i,exam):
        path=self.draft_path(i); qs=exam['questions']; answers=json.loads(path.read_text(encoding='utf-8')) if path.exists() else ['']*len(qs)
        self.page(exam['title']); status=tk.StringVar(value='Draft on this computer · not submitted')
        ttk.Label(self.body,textvariable=status).pack(anchor='w'); boxes=[]
        def values(): return [box.get('1.0','end-1c') for box in boxes]
        def persist():
            tmp=path.with_suffix('.tmp'); tmp.write_text(json.dumps(values()),encoding='utf-8'); tmp.replace(path)
            status.set('Saved on this computer · not submitted')
        def changed(event):
            if event.widget.edit_modified():
                event.widget.edit_modified(False); status.set('Not saved'); persist()
        for n,q in enumerate(qs):
            self.label(f'{n+1}. {q}',True); box=tk.Text(self.body,height=8,wrap='word',undo=True,padx=8,pady=8)
            box.insert('1.0',answers[n]); box.edit_modified(False); box.pack(fill='x'); boxes.append(box); box.bind('<<Modified>>',changed)
        def submit():
            persist()
            if not messagebox.askyesno('Submit answers?','Your answers will become final. Submit now?'): return
            receipt=self.api.call('submit',id=i,answers=values()); path.unlink(missing_ok=True)
            self.review(i,exam,dict(student=self.user['name'],answers=values(),**receipt))
        self.button('Submit answers',submit); self.button('Save and return to my tests',lambda:(persist(),self.home()))


if __name__=='__main__':
    root=tk.Tk(); Desktop(root); root.mainloop()