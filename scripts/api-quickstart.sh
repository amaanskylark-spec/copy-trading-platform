#!/usr/bin/env bash
# Paper quick-start through the REST API: login → master + 2 children → child limits → group with a member
# override → configuration (Manual, selected group) → recipient preview → activate in PAPER → simulated master
# order → shows the copies. Creates PAPER accounts only; never places a live order.
#
#   EMAIL=you@example.com PASSWORD='YourPassword1' ./scripts/api-quickstart.sh
#   REGISTER=1 EMAIL=... PASSWORD=... ./scripts/api-quickstart.sh     # also create the login first
#   API=https://trade.example.com/api/v1 ...                            # another server
# Requires curl and jq. Account client codes get a random suffix so the script can be re-run.
set -euo pipefail
command -v jq >/dev/null || { echo "jq is required (sudo apt-get install jq)"; exit 1; }
API=${API:-http://127.0.0.1:4000/api/v1}
EMAIL=${EMAIL:?set EMAIL}; PASS=${PASSWORD:?set PASSWORD}
S=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n' | tr a-f A-F)

# 1. (optional) create the login, then sign in
if [ "${REGISTER:-0}" = "1" ]; then
  curl -sf -X POST $API/auth/register -H 'content-type: application/json' \
    -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"displayName\":\"Me\"}" > /dev/null
fi
TOKEN=$(curl -sf -X POST $API/auth/login -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" | jq -r .data.accessToken)
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')

# 2. Add accounts (PAPER here; for Angel One see below)
MASTER=$(curl -sf "${H[@]}" -X POST $API/accounts -d '{"broker":"PAPER","accountRole":"MASTER","clientCode":"PMASTER'$S'","displayName":"My master"}' | jq -r .data.id)
WIFE=$(curl -sf "${H[@]}" -X POST $API/accounts -d '{"broker":"PAPER","accountRole":"CHILD","clientCode":"PWIFE'$S'","displayName":"Wife","automationEligible":true}' | jq -r .data.id)
DAD=$(curl -sf "${H[@]}" -X POST $API/accounts -d '{"broker":"PAPER","accountRole":"CHILD","clientCode":"PDAD'$S'","displayName":"Dad","automationEligible":true}' | jq -r .data.id)

# 3. Child settings: cap Dad at 50 per order and a ₹5,000 daily loss
curl -sf "${H[@]}" -X PATCH $API/accounts/$DAD -d '{"maxOrderQuantity":50,"maxDailyLoss":5000}' > /dev/null

# 4. Group with both children; Wife gets 2 lots per order
GROUP=$(curl -sf "${H[@]}" -X POST $API/groups -d "{\"name\":\"My Family $S\",\"defaultQuantityMode\":\"MULTIPLIER\",\"defaultMultiplier\":1,\"memberAccountIds\":[\"$WIFE\",\"$DAD\"]}" | jq -r .data.id)
MEMBER=$(curl -sf "${H[@]}" $API/groups/$GROUP | jq -r --arg a "$WIFE" '.data.members[] | select(.accountId==$a) | .id')
curl -sf "${H[@]}" -X PATCH $API/groups/$GROUP/members/$MEMBER -d '{"quantityModeOverride":"FIXED","fixedQuantityOverride":2}' > /dev/null

# 5. Configuration (created paused, PAPER) copying to the group in Manual mode
CFG=$(curl -sf "${H[@]}" -X POST $API/copy-configurations -d "{\"name\":\"Family copy $S\",\"masterAccountId\":\"$MASTER\",\"tradingMode\":\"MANUAL\"}")
ID=$(echo "$CFG" | jq -r .data.id); V=$(echo "$CFG" | jq -r .data.version)
V=$(curl -sf "${H[@]}" -X PUT $API/copy-configurations/$ID/selected-groups -d "{\"scope\":\"MANUAL\",\"groupIds\":[\"$GROUP\"],\"expectedVersion\":$V}" | jq -r .data.version)

# 6. Preview who will receive copies, then activate in PAPER with that preview's hash
PREVIEW=$(curl -sf "${H[@]}" -X POST $API/copy-configurations/$ID/preview-recipients -d '{}')
echo 'Recipients (server preview):'; echo "$PREVIEW" | jq -r '.data.recipients[] | "  \(.displayName): \(if .eligible then "WILL receive" else "excluded" end)"'
HASH=$(echo "$PREVIEW" | jq -r .data.recipientHash)
curl -sf "${H[@]}" -X POST $API/copy-configurations/$ID/activate -d "{\"expectedVersion\":$V,\"recipientHash\":\"$HASH\",\"confirm\":true,\"executionMode\":\"PAPER\"}" | jq -r '"  enabled=\(.data.configuration.enabled) mode=\(.data.configuration.executionMode)"'

# 7. Test: simulate a master order and watch the copies
sleep 2
curl -sf "${H[@]}" -X POST $API/simulator/master-orders -d "{\"masterAccountId\":\"$MASTER\",\"symbol\":\"SBIN-EQ\",\"side\":\"BUY\",\"orderType\":\"LIMIT\",\"price\":800,\"quantity\":10}" > /dev/null
sleep 6
echo 'Copies:'
curl -sf "${H[@]}" "$API/copy-tasks?configurationId=$ID" | jq -r '.data[] | "  \(.account.displayName): \(.status) qty=\(.requestedQuantity)"'
echo "Done. Open the app → Dashboard / Orders & copy log to see these copies. Pause with: POST $API/copy-configurations/$ID/pause"
