import json
import sqlite3
import tempfile
import threading
import tkinter as tk
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from wsgiref.simple_server import make_server, WSGIRequestHandler

import desktop
import service


class Quiet(WSGIRequestHandler):
    def log_message(self,*args): pass


class Workflow(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup); self.folder=Path(tmp.name)
        old=service.DB; self.addCleanup(setattr,service,'DB',old); service.DB=str(self.folder/'db')
        service.initialize(); self.pw='a test-only password'
        with closing(sqlite3.connect(service.DB)) as db, db: service.account(db,'admin',self.pw,'admin')
        self.server=make_server('127.0.0.1',0,service.app,handler_class=Quiet); self.addCleanup(self.server.server_close)
        self.start_server(); self.addCleanup(lambda:self.server.shutdown() if self.running else None)
        self.url=f'http://127.0.0.1:{self.server.server_port}'; self.admin=self.client('admin')
        for name in ('amy','bob'): self.admin.call('account',name=name,password=self.pw)
        self.amy=self.client('amy'); self.bob=self.client('bob')

    def start_server(self):
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True); self.thread.start(); self.running=True

    def client(self,name):
        api=desktop.Connection(self.url); api.token=api.call('login',name=name,password=self.pw)['token']; return api

    def test_access_receipt_and_retry(self):
        spec=dict(title='History',questions=['Explain why.','What changed?']); i=self.admin.call('save',**spec)['id']
        self.assertEqual(self.amy.call('list'),[])
        for op in ('open','save','account','review','submit'):
            with self.assertRaises(ValueError): self.amy.call(op,id=i)
        self.admin.call('save',id=i,publish=True,**spec)
        self.assertEqual(self.amy.call('list')[0]['id'],i)
        with self.assertRaises(ValueError): self.admin.call('save',id=i,**spec)
        submission=dict(id=i,answers=['First\nparagraph','Second']); receipt=self.amy.call('submit',**submission)
        self.assertEqual(receipt,self.amy.call('submit',**submission))
        with self.assertRaises(ValueError): self.amy.call('submit',id=i,answers=['changed',''])
        self.assertIsNone(self.bob.call('open',id=i)['answers'])
        with self.assertRaises(ValueError): self.bob.call('review',id=i)
        self.assertEqual(self.admin.call('review',id=i),[dict(student='amy',answers=submission['answers'],**receipt)])
        self.amy.call('logout')
        with self.assertRaises(ValueError): self.amy.call('list')

    def test_native_draft_during_disconnect(self):
        i=self.admin.call('save',title='Writing',questions=['Describe your reasoning.'],publish=True)['id']
        root=tk.Tk(); root.withdraw(); self.addCleanup(root.destroy)
        ui=desktop.Desktop(root,self.folder); ui.api=self.amy; ui.user=dict(name='amy',role='student'); ui.open(i)
        self.server.shutdown(); self.thread.join(); self.running=False
        box=next(w for w in ui.body.winfo_children() if isinstance(w,tk.Text)); box.insert('end','Line one\nLine two'); root.update()
        self.assertEqual(json.loads(ui.draft_path(i).read_text()),['Line one\nLine two'])
        self.start_server(); ui.home(); ui.open(i); root.update()
        box=next(w for w in ui.body.winfo_children() if isinstance(w,tk.Text)); self.assertEqual(box.get('1.0','end-1c'),'Line one\nLine two')
        with patch('desktop.messagebox.askyesno',return_value=True):
            next(w for w in ui.body.winfo_children() if isinstance(w,desktop.ttk.Button) and w.cget('text')=='Submit answers').invoke()
        self.assertFalse(ui.draft_path(i).exists()); self.assertEqual(self.admin.call('review',id=i)[0]['answers'],['Line one\nLine two'])


if __name__=='__main__': unittest.main()