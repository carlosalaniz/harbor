#!/bin/sh
# Network Drive with a real Samba in a throwaway container: sh images/network-drive/test-live.sh [image]
# About a minute. It makes and removes its own container and network, and needs nothing but Docker.
set -eu
cd "$(dirname "$0")"
IMAGE=${1:-harbor-network-drive:test}; [ $# -gt 0 ] || docker build -q -t "$IMAGE" . >/dev/null
N=nd-test-$$; trap 'docker rm -f $N >/dev/null 2>&1' EXIT
docker run -d --name $N "$IMAGE" >/dev/null
docker exec -i $N sh -s <<'IN'
set -u; bad=0; cd /tmp # nothing is installed here: what the image lacks must fail
ok() { echo "ok   $1"; }; no() { echo "FAIL $1"; bad=1; }
yes_() { n=$1; shift; "$@" >/tmp/out 2>&1 && ok "$n" || { no "$n"; cat /tmp/out; }; }
not_() { n=$1; shift; "$@" >/tmp/out 2>&1 && { no "$n"; cat /tmp/out; } || ok "$n"; }
call() { node -e 'const [m,p,b]=process.argv.slice(1);fetch("http://127.0.0.1:8080/api"+p,{method:m,headers:{"X-Network-Drive":"1"},...(b?{body:b}:{})}).then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)})' "$@"; }
of() { call GET /state | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>console.log(eval("(s)=>"+process.argv[1])(JSON.parse(t))))' "$1"; }
smb() { u=$1; f=$2; shift 2; smbclient "//127.0.0.1/$f" -s /run/network-drive/smb.conf -U "$u" -c "$*" >/tmp/o 2>&1; r=$?; cat /tmp/o; [ $r = 0 ] && ! grep -q NT_STATUS /tmp/o; }
for i in $(seq 40); do call GET /state >/dev/null 2>&1 && break; sleep 0.25; done; sleep 1
echo hello > s; head -c 60000000 /dev/urandom > m60
yes_ "add Ana" call POST /people '{"name":"Ana","login":"ana","password":"fixture-ana-1"}'
yes_ "add TV" call POST /people '{"name":"TV","login":"tv","password":"fixture-tv-1"}'
A=$(of 's.people[0].id'); T=$(of 's.people[1].id')
yes_ "make a folder" call POST /folders "{\"name\":\"Año & co\",\"limit\":100000000,\"access\":{\"$A\":\"write\",\"$T\":\"read\"}}"
F=$(of 's.folders[0].id'); S="Año & co"
yes_ "Ana writes" smb ana%fixture-ana-1 "$S" "put s one; mkdir dir"
yes_ "TV reads" smb tv%fixture-tv-1 "$S" "get one /tmp/one"
not_ "TV does not write" smb tv%fixture-tv-1 "$S" "put s two"
not_ "a wrong password" smb ana%wrong "$S" "ls"
not_ "nobody without a name" smb % "$S" "ls"
[ "$(stat -c %u "/files/$S/one")" = 1000 ] && ok "files belong to the folder's owner" || no "files belong to the folder's owner"
smb ana%fixture-ana-1 "$S" "ls" | grep -q "97656 blocks of size 1024" && ok "a computer sees the limit as the size" || no "a computer sees the limit as the size"
smb ana%fixture-ana-1 "$S" "put m60 a; put m60 b; put m60 c" >/dev/null
for i in $(seq 40); do smb ana%fixture-ana-1 "$S" "put s probe; rm probe" >/dev/null || break; sleep 0.5; done
[ "$(of 's.folders[0].full')" = true ] && ok "the page says full" || no "the page says full"
not_ "over the limit: no new file" smb ana%fixture-ana-1 "$S" "put s three"
not_ "over the limit: no more in an old file" smb ana%fixture-ana-1 "$S" "put m60 one"
yes_ "over the limit: read, rename, delete" smb ana%fixture-ana-1 "$S" "get one /tmp/one; rename a a2; rm a2; rm b; rm c; rmdir dir"
for i in $(seq 60); do smb ana%fixture-ana-1 "$S" "put s three" >/dev/null && break; sleep 0.5; done
yes_ "room again: files go in" smb ana%fixture-ana-1 "$S" "put s four"
yes_ "rename the folder" call PATCH /folders/$F '{"name":"Files"}'
yes_ "the files moved with it" smb ana%fixture-ana-1 Files "get four /tmp/four"
yes_ "Ana may only open" call PUT /folders/$F/access/$A '{"access":"read"}'
not_ "Ana does not write any more" smb ana%fixture-ana-1 Files "put s five"
yes_ "TV has no access" call PUT /folders/$F/access/$T '{"access":"none"}'
not_ "TV does not come in any more" smb tv%fixture-tv-1 Files "ls"
yes_ "new password" call PATCH /people/$A '{"password":"fixture-ana-2"}'
not_ "the old password is over" smb ana%fixture-ana-1 Files "ls"
yes_ "the new one works" smb ana%fixture-ana-2 Files "ls"
yes_ "Ana is off" call PATCH /people/$A '{"active":false}'
not_ "Ana does not come in while off" smb ana%fixture-ana-2 Files "ls"
yes_ "Ana is on again" call PATCH /people/$A '{"active":true}'
yes_ "with the same password" smb ana%fixture-ana-2 Files "ls"
not_ "delete asks for the name" call DELETE /folders/$F '{"confirm":"files"}'
yes_ "remove TV" call DELETE /people/$T
yes_ "delete the folder" call DELETE /folders/$F '{"confirm":"Files"}'
sleep 1; [ -z "$(ls -A /files)" ] && ok "nothing is left" || { no "nothing is left"; ls -A /files; }
not_ "another website cannot ask" wget -qO- http://127.0.0.1:8080/api/state
mkdir "/files/Old disk"; echo keep > "/files/Old disk/k"; chown 1234 "/files/Old disk" "/files/Old disk/k"
yes_ "a folder that was there" call POST /folders "{\"name\":\"Old disk\",\"access\":{\"$A\":\"write\"}}"
yes_ "keeps its files" smb ana%fixture-ana-2 "Old disk" "get k /tmp/k; put s n"
[ "$(stat -c %u "/files/Old disk/n")" = 1234 ] && ok "and its owner" || no "and its owner"
yes_ "a folder to fill" call POST /folders "{\"name\":\"Again\",\"limit\":100000000,\"access\":{\"$A\":\"write\"}}"
smb ana%fixture-ana-2 Again "put m60 a; put m60 b; put m60 c" >/dev/null
for i in $(seq 40); do smb ana%fixture-ana-2 Again "put s probe; rm probe" >/dev/null || break; sleep 0.5; done
not_ "it is full" smb ana%fixture-ana-2 Again "put s x"
yes_ "delete it while full" call DELETE "/folders/$(of 's.folders.find(f=>f.name==="Again").id')" '{"confirm":"Again"}'
yes_ "a new one with that name" call POST /folders "{\"name\":\"Again\",\"limit\":100000000,\"access\":{\"$A\":\"write\"}}"
yes_ "takes files" smb ana%fixture-ana-2 Again "put s x; put m60 a; put m60 b; put m60 c"
for i in $(seq 40); do smb ana%fixture-ana-2 Again "put s probe; rm probe" >/dev/null || break; sleep 0.5; done
not_ "full again" smb ana%fixture-ana-2 Again "put s y"
[ "$(of 's.drive.problem')" = null ] && ok "no problem on the page" || no "no problem on the page"
exit $bad
IN
docker exec $N sh -c 'rm /files/Again/[abc]'
docker restart -t 5 $N >/dev/null; sleep 4
docker exec $N smbclient "//127.0.0.1/Old disk" -s /run/network-drive/smb.conf -U ana%fixture-ana-2 -c ls | grep -q " k " && echo "ok   after a restart" || { echo "FAIL after a restart"; docker logs --tail 20 $N; exit 1; }
docker exec $N sh -c 'cd /tmp; for i in 1 2 3 4 5 6 7 8; do smbclient //127.0.0.1/Again -s /run/network-drive/smb.conf -U ana%fixture-ana-2 -c "put s z" && exit 0; sleep 1; done; exit 1' >/dev/null 2>&1 && echo "ok   emptied before the restart: takes files" || { echo "FAIL emptied before the restart: takes files"; exit 1; }
echo "Network Drive: all passed"
