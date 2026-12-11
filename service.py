"""NextExam JSON service and first-administrator setup."""
import argparse
import getpass
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from contextlib import closing
from datetime import datetime, timezone
from wsgiref.simple_server import make_server

DB = os.environ.get('NEXTEXAM_DB', 'nextexam.sqlite3')
SCHEMA = '''
CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY, salt BLOB NOT NULL, digest BLOB NOT NULL, role TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, name TEXT NOT NULL, expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS exams(id INTEGER PRIMARY KEY, title TEXT NOT NULL, questions TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS submissions(exam INTEGER, student TEXT, answers TEXT NOT NULL, received TEXT NOT NULL, PRIMARY KEY(exam,student));
'''


class Problem(ValueError):
    def __init__(self, message, status='400 Bad Request'):
        super().__init__(message)
        self.status = status


def initialize():
    with closing(sqlite3.connect(DB)) as db:
        db.executescript(SCHEMA)


def text(value, label):
    if not isinstance(value, str) or not value.strip():
        raise Problem(f'{label} is required.')
    return value.strip()


def key(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64*1024**2)


def account(db, name, password, role):
    name = text(name, 'Username').casefold()
    if not isinstance(password, str) or len(password) < 12:
        raise Problem('Use a password with at least 12 characters.')
    salt = secrets.token_bytes(16)
    try:
        db.execute('INSERT INTO users VALUES(?,?,?,?)', (name, salt, key(password, salt), role))
    except sqlite3.IntegrityError:
        raise Problem('Username already exists.')


def dispatch(db, op, data, token):
    fingerprint = lambda s: hashlib.sha256(s.encode()).hexdigest()
    if op == 'login':
        name = text(data.get('name'), 'Username').casefold()
        row = db.execute('SELECT salt,digest,role FROM users WHERE name=?', (name,)).fetchone()
        password = data.get('password')
        if not isinstance(password, str) or not hmac.compare_digest(key(password, row[0] if row else bytes(16)), row[1] if row else b''):
            raise Problem('Incorrect username or password.', '401 Unauthorized')
        token = secrets.token_urlsafe(32)
        db.execute('DELETE FROM sessions WHERE expires<=?', (time.time(),))
        db.execute('INSERT INTO sessions VALUES(?,?,?)', (fingerprint(token), name, time.time()+86400))
        return dict(token=token, name=name, role=row[2])
    user = db.execute('SELECT name,role FROM sessions JOIN users USING(name) WHERE hash=? AND expires>?', (fingerprint(token), time.time())).fetchone()
    if not user:
        raise Problem('Please sign in again.', '401 Unauthorized')
    name, role = user
    if op == 'logout':
        db.execute('DELETE FROM sessions WHERE hash=?', (fingerprint(token),))
        return {}
    if op == 'list':
        rows = db.execute('SELECT id,title,published,(SELECT received FROM submissions WHERE exam=id AND student=?) FROM exams WHERE published=1 OR ?=\'admin\' ORDER BY id DESC', (name,role))
        return [dict(id=i,title=t,published=p,received=r) for i,t,p,r in rows]
    if op in ('account','save','review') and role != 'admin':
        raise Problem('Administrator access required.', '403 Forbidden')
    if op == 'account':
        account(db, data.get('name'), data.get('password'), 'student')
        return {}
    if op == 'save':
        title = text(data.get('title'), 'Test name')
        qs = data.get('questions')
        if not isinstance(qs,list) or not qs:
            raise Problem('Add at least one question.')
        qs = json.dumps([text(q,'Question') for q in qs])
        args = (title, qs, int(data.get('publish') is True))
        if data.get('id') is None:
            return dict(id=db.execute('INSERT INTO exams(title,questions,published) VALUES(?,?,?)',args).lastrowid)
        if not db.execute('UPDATE exams SET title=?,questions=?,published=? WHERE id=? AND published=0',(*args,data['id'])).rowcount:
            raise Problem('This test no longer exists or was already published.')
        return dict(id=data['id'])
    exam = db.execute('SELECT title,questions,published FROM exams WHERE id=?', (data.get('id'),)).fetchone()
    if not exam or (not exam[2] and role != 'admin'):
        raise Problem('Test not found.', '404 Not Found')
    qs = json.loads(exam[1])
    if op == 'open':
        own = db.execute('SELECT answers,received FROM submissions WHERE exam=? AND student=?',(data['id'],name)).fetchone()
        return dict(title=exam[0],questions=qs,published=exam[2],answers=json.loads(own[0]) if own else None,received=own[1] if own else None)
    if op == 'review':
        rows = db.execute('SELECT student,answers,received FROM submissions WHERE exam=? ORDER BY received',(data['id'],))
        return [dict(student=s,answers=json.loads(a),received=r) for s,a,r in rows]
    if op == 'submit' and role == 'student' and exam[2]:
        answers = data.get('answers')
        if not isinstance(answers,list) or len(answers)!=len(qs) or not all(isinstance(a,str) for a in answers):
            raise Problem('Expected one answer field per question.')
        payload = json.dumps(answers)
        stamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
        db.execute('INSERT OR IGNORE INTO submissions VALUES(?,?,?,?)',(data['id'],name,payload,stamp))
        saved,stamp = db.execute('SELECT answers,received FROM submissions WHERE exam=? AND student=?',(data['id'],name)).fetchone()
        if saved != payload:
            raise Problem('Already submitted. Open the test to view the recorded answers.', '409 Conflict')
        return dict(received=stamp)
    raise Problem('Action unavailable.', '403 Forbidden')


def app(env, respond):
    try:
        if env['REQUEST_METHOD'] != 'POST':
            raise Problem('Use POST.', '405 Method Not Allowed')
        size = int(env.get('CONTENT_LENGTH') or 0)
        if not 0 < size <= 8*1024**2:
            raise Problem('Request empty or larger than 8 MiB.')
        data = json.loads(env['wsgi.input'].read(size))
        if not isinstance(data,dict):
            raise Problem('Expected an object.')
        with closing(sqlite3.connect(DB)) as db, db:
            result = dispatch(db,env['PATH_INFO'].strip('/'),data,env.get('HTTP_AUTHORIZATION','').removeprefix('Bearer '))
        status = '200 OK'
    except Problem as e:
        status,result = e.status,dict(error=str(e))
    except (ValueError,TypeError,sqlite3.ProgrammingError):
        status,result = '400 Bad Request',dict(error='Invalid request.')
    body = json.dumps(result).encode()
    respond(status,[('Content-Type','application/json'),('Cache-Control','no-store'),('Content-Length',str(len(body)))])
    return [body]


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--admin', metavar='USERNAME')
    parser.add_argument('--port', type=int, default=8765)
    args = parser.parse_args()
    initialize()
    if args.admin:
        try:
            with closing(sqlite3.connect(DB)) as db, db:
                account(db,args.admin,getpass.getpass('New administrator password: '),'admin')
        except Problem as error:
            parser.exit(1, str(error)+'\n')
    else:
        with make_server('127.0.0.1',args.port,app) as server:
            print(f'NextExam listening on 127.0.0.1:{args.port}',flush=True)
            server.serve_forever()