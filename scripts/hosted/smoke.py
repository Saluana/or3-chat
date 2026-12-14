"""Isolated integration test using the saved production config as read-only input."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
import rollout as r

if __name__ != '__main__' or len(sys.argv) != 2:
    raise SystemExit('Run smoke.py <directory of saved production configuration>')
config = Path(sys.argv[1]).resolve()
project = 'or3uitest' + uuid.uuid4().hex[:10]
src = Path(__file__).resolve().parent
root = tempfile.TemporaryDirectory()
os.chdir(root.name)
r.ROOT = Path.cwd()
for file in ('or3-private.service', 'nginx.conf', 'edge.yaml'):
    shutil.copyfile(config / file, file)
subprocess.run(['git', 'apply', str(src / 'startup.patch')], check=True)
r.CACHE = r.ROOT / 'cache/_nuxt'
r.CACHE.mkdir(parents=True)
r.STATE = r.ROOT / 'ui-state.json'
r.PENDING = r.ROOT / 'ui-pending.json'
r.OVERRIDE = r.ROOT / 'ui.yaml'
r.APP = project + '-app-1'
r.GATE = project + '-gate-1'
r.COMPOSE[2:2] = ['-p', project]
r.tag = lambda rev: project + ':' + rev
node = 'node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205'
nginx = 'nginx@sha256:f0727776f9401cbf050049551a438f4a5343b007220b14c9432af54a0bb9a849'
Path('app.js').write_text("""
const fs=require('fs'), http=require('http')
const name=require('path').basename(__filename)
const manifest=fs.readFileSync('/app/.output/public/_nuxt/builds/latest.json')
const id=JSON.parse(manifest).id
http.createServer((req,res)=>{
 if(req.url.startsWith('/api/health')) return res.end('{"status":"ok"}')
 if(req.url.startsWith('/welcome')) return res.writeHead(200,{'Content-Type':'text/html'}).end('<script src="/_nuxt/'+name+'"></script><script>window.app={buildId:"'+id+'"}</script>')
 if(req.url.startsWith('/_nuxt/builds/latest.json')) return res.end(manifest)
 if(req.url==='/_nuxt/'+name) return res.writeHead(200,{'Content-Type':'text/javascript'}).end(fs.readFileSync(__filename))
 res.writeHead(404).end()
}).listen(3000)
""")
Path('compose.yaml').write_text(f"""services:
  app:
    platform: linux/amd64
    profiles: [private]
    stop_grace_period: 1s
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/api/health').catch(()=>process.exit(1))"]
      interval: 1s
      timeout: 3s
      retries: 5
  gate:
    image: {nginx}
    user: '101:101'
    entrypoint: [nginx, -g, 'daemon off;']
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
      - ./cache:/var/cache/or3-ui:ro
  vault:
    image: {node}
    command: ['node','-e','setInterval(()=>{{}}, 999999)']
    stop_grace_period: 1s
networks:
  default:
    internal: true
""")
Path('console.yaml').write_text('services: {}\n')
def get(url):
    public = url.startswith('https://')
    route = '/' + url.split('/', 3)[3]
    script = """
require('http').get({hostname:process.argv[1],port:process.argv[2],path:process.argv[3],headers:{Host:'or3.chat','CF-Connecting-IP':'127.0.0.1'}},res=>{
 if(res.statusCode!==200) process.exit(1)
 const data=[]
 res.on('data',b=>data.push(b))
 res.on('end',()=>console.log(JSON.stringify([Buffer.concat(data).toString(),res.headers['content-type']||''])))
}).on('error',()=>process.exit(1))
"""
    body, mime = json.loads(r.run('docker','exec', project+'-vault-1','node','-e', script,
                 'gate' if public else 'app', '8080' if public else '3000', route))
    return body.encode(), mime.encode()
r.get = get
def others():
    return r.run('docker','inspect','-f','{{.Id}}',r.GATE,project+'-vault-1')
built=[]
try:
    for c in 'abc':
        rev = c*40
        Path('latest.json').write_text(json.dumps({'id':rev}))
        Path('Dockerfile').write_text(f"""FROM {node}
RUN mkdir -p /nodejs/bin && ln -s /usr/local/bin/node /nodejs/bin/node
COPY latest.json /app/.output/public/_nuxt/builds/latest.json
COPY app.js /app/.output/public/_nuxt/{c*8}.js
CMD ["node","/app/.output/public/_nuxt/{c*8}.js"]
LABEL org.opencontainers.image.revision={rev}
""")
        subprocess.run(['docker','build','--platform','linux/amd64','-t',r.tag(rev),'.'],check=True)
        built.append(r.image(rev,r.run('docker','image','inspect','-f','{{.Id}}',r.tag(rev))))
    a,b,c=built
    r.write(r.OVERRIDE,r.override(a))
    r.record(r.STATE, {'current':a,'previous':None})
    subprocess.run([*r.COMPOSE,'up','--wait','-d'],check=True)
    ids = others()
    print('initial',r.probe(a),flush=True)
    r.activate(r.status(),b,'deploy')
    assert r.status()['current']==b and others()==ids
    assert get('https://or3.chat/_nuxt/aaaaaaaa.js')[0]==Path('app.js').read_bytes()
    print('old chunk served successfully',flush=True)
    r.activate(r.status(),c,'promote')
    subprocess.run([*r.COMPOSE,'up','--wait','-d','--force-recreate','--no-deps','app'],check=True)
    assert r.status()=={'current':c,'previous':b} and others()==ids
    assert get('https://or3.chat/_nuxt/aaaaaaaa.js')[0]==Path('app.js').read_bytes()
    r.activate(r.status(),b,'rollback')
    assert r.status()['current']==b and others()==ids
    probe=r.probe
    def fail(target, restoring=False):
        if target==c: raise RuntimeError('forced bad health')
        return probe(target, restoring=restoring)
    r.probe=fail
    try: r.activate(r.status(),c,'deploy')
    except RuntimeError as e: assert str(e)=='forced bad health'
    else: raise AssertionError('must fail')
    assert r.status()['current']==b and not r.PENDING.exists() and others()==ids
    print('smoke passed',Path('ui-history.jsonl').read_text())
finally:
    if r.OVERRIDE.exists():
        subprocess.run([*r.COMPOSE,'down','--timeout','2'])
    for target in built:
        subprocess.run(['docker','image','rm',r.tag(target['commit'])])
    os.chdir(src)
    root.cleanup()
