#!/usr/bin/env bash
# End-to-end PAPER smoke test against a running API + worker (demo seed required).
set -euo pipefail
B=${API:-http://127.0.0.1:4000/api/v1}
j() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const o=JSON.parse(s);console.log(eval('o.'+process.argv[1]))})" "$1"; }
TOKEN=$(curl -sf -X POST $B/auth/login -H 'content-type: application/json' -d '{"email":"demo@example.com","password":"DemoPass#2026"}' | j data.accessToken)
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
ACC=$(curl -sf "${H[@]}" $B/accounts)
MASTER=$(echo "$ACC" | j "data.find(a=>a.accountRole==='MASTER').id")
C1=$(echo "$ACC" | j "data.filter(a=>a.accountRole==='CHILD')[0].id")
C2=$(echo "$ACC" | j "data.filter(a=>a.accountRole==='CHILD')[1].id")
C3=$(echo "$ACC" | j "data.filter(a=>a.accountRole==='CHILD')[2].id")
echo "master=$MASTER children=$C1 $C2 $C3"
STAMP=$(date +%s)
G1=$(curl -sf "${H[@]}" -X POST $B/groups -d "{\"name\":\"Smoke Family $STAMP\",\"memberAccountIds\":[\"$C1\",\"$C2\"]}" | j data.id)
G2=$(curl -sf "${H[@]}" -X POST $B/groups -d "{\"name\":\"Smoke Plan $STAMP\",\"memberAccountIds\":[\"$C2\",\"$C3\"]}" | j data.id)
CFG=$(curl -sf "${H[@]}" -X POST $B/copy-configurations -d "{\"name\":\"Smoke $STAMP\",\"masterAccountId\":\"$MASTER\",\"tradingMode\":\"AUTOMATE\",\"recipientScope\":\"SELECTED\"}")
CID=$(echo "$CFG" | j data.id); V=$(echo "$CFG" | j data.version)
V=$(curl -sf "${H[@]}" -X PUT $B/copy-configurations/$CID/selected-groups -d "{\"scope\":\"AUTOMATION\",\"groupIds\":[\"$G1\",\"$G2\"],\"expectedVersion\":$V}" | j data.version)
PREV=$(curl -sf "${H[@]}" -X POST $B/copy-configurations/$CID/preview-recipients -d '{}')
echo "preview eligible: $(echo "$PREV" | j 'data.recipients.filter(r=>r.eligible).length') (C2 is in both groups → must be 3, not 4)"
HASH=$(echo "$PREV" | j data.recipientHash)
curl -sf "${H[@]}" -X POST $B/copy-configurations/$CID/activate -d "{\"expectedVersion\":$V,\"recipientHash\":\"$HASH\",\"confirm\":true,\"executionMode\":\"PAPER\"}" | j 'data.configuration.enabled' | sed 's/^/enabled: /'
OID=$(curl -sf "${H[@]}" -X POST $B/simulator/master-orders -d "{\"masterAccountId\":\"$MASTER\",\"symbol\":\"SBIN-EQ\",\"side\":\"BUY\",\"orderType\":\"LIMIT\",\"price\":800,\"quantity\":10}" | j data.brokerOrderId)
echo "master order $OID placed; waiting for worker…"
sleep 6
curl -sf "${H[@]}" "$B/copy-tasks?configurationId=$CID&pageSize=50" | j "data.map(t=>t.account.displayName+' '+t.action+' '+t.status+' qty='+t.requestedQuantity).join('\n')"
curl -sf "${H[@]}" -X POST $B/copy-configurations/$CID/pause -d '{"reason":"smoke done"}' | j 'data.enabled' | sed 's/^/enabled after pause: /'
