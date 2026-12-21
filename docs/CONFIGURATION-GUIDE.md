# Configuration Guide

How to build integrations by configuring the gateway in the database.

- [1. How it works](#1-how-it-works)
- [2. Tutorial: build a flow from scratch](#2-tutorial-build-a-flow-from-scratch)
- [3. Reference](#3-reference)
- [4. Recipes](#4-recipes)
- [5. Custom classes (Java)](#5-custom-classes-java)
- [6. Validation errors and how to fix them](#6-validation-errors-and-how-to-fix-them)
- [7. Working practices](#7-working-practices)

The examples use the local stack from [MAKEFILE.md](MAKEFILE.md) (`make run`), with PostgreSQL, the WireMock downstreams and the demo data. Every output shown below was produced by the running application.

---

## 1. How it works

```
client ──► GET /api/v2/accounts/1001/overview
              │
              ▼
        ┌─ gw_flow ──────────────── matched by http_method + path_pattern
        │    │
        │    ├─ request schema check (optional)
        │    │
        │    ├─ gw_flow_step, step_order 1 ─┬─ "account" ──► CORE_BANKING  (in parallel)
        │    │                              └─ "history" ──► CORE_BANKING
        │    ├─ gw_flow_step, step_order 2 ─── ...           (after group 1 finishes)
        │    │      each step: STEP_REQUEST mapping rules build what is sent
        │    │
        │    └─ FLOW_RESPONSE mapping rules build what the client gets
        │
client ◄── 200 {"account": {...}, "recent": [...]}
```

Seven tables hold the configuration:

| Table | Holds | You need it for |
|---|---|---|
| `gw_flow` | one row per inbound endpoint | every integration |
| `gw_flow_step` | one row per downstream call | every call to another system |
| `gw_mapping_rule` | one row per field to write | building step requests and the client response |
| `gw_lookup_entry` | code translation tables | translating codes, e.g. `A` → `ACTIVE`, and error mapping |
| `gw_error_map` | error lists as JSON | picking one field (e.g. a friendly message) of the error entry that matches a code ([§3.5a](#35a-gw_error_map)) |
| `gw_json_schema` | JSON Schemas | validating requests and responses |
| `gw_target_system` | one row per downstream system: base URL (IP/host + port), timeouts | where the steps send their calls |
| `gw_target_system_header` | fixed headers per downstream system | e.g. `X-Channel-Id`, API keys (as `${ENV}` placeholders) |

**When changes take effect:** config is read at startup. After changing rows, call `make reload` (`POST /admin/config/reload` with header `X-Admin-Token`). The app validates the whole configuration first:
- If it is valid, it is switched in atomically, and requests already in progress finish on the old version.
- If it is invalid, you get a `422` listing every problem, and the old configuration keeps running.

**Downstream addresses.** A step names a target system, such as `CORE_BANKING`. Its base URL (IP/host and port), timeouts and fixed headers come from `gw_target_system`, and can be changed with a reload. A system can also be defined in `application.yml`; the database row wins when both exist. See [Recipe 4.13](#413-downstream-systems-add-one-change-its-ip--port).

---

## 2. Tutorial: build a flow from scratch

We'll build `GET /api/v2/accounts/{accountNo}/overview`. It calls core banking twice **in parallel**, once for account details and once for recent history, and merges the results:

```json
{
  "account": { "number": "1001", "holder": "BUDI SANTOSO", "status": "ACTIVE", "balance": 1500000.00 },
  "recent": [ { "date": "01/10/2026", "amount": 150000.00, "direction": "CREDIT" }, ... ],
  "historyStatus": "SUCCESS",
  "requestedBy": "teller-07"
}
```

The downstream (core banking) responses look like this:

```
GET /core/accounts/1001             → {"acctNo":"1001","acctName":"BUDI SANTOSO","availBal":"1500000.00","ccy":"IDR","statusCd":"A"}
GET /core/accounts/1001/history?limit=3 → {"items":[{"trxDt":"20261001","amt":"150000.00","dc":"C"}, ...]}
```

The complete script is in [`examples/account-overview.sql`](examples/account-overview.sql). Run the snippets below one by one in `make psql`, or run the whole file:
`docker compose exec -T postgres psql -U gateway -d gateway < docs/examples/account-overview.sql`

### Step 1: plan on paper

| Question | Answer |
|---|---|
| Inbound endpoint? | `GET /v2/accounts/{accountNo}/overview` (the `/api` prefix is added automatically) |
| Which calls? | `account`: `GET /core/accounts/{acc}`; `history`: `GET /core/accounts/{acc}/history?limit=3` |
| Order? | Neither needs the other's result, so both get `step_order = 1` and run in parallel. |
| If one fails? | The account is essential (`STOP`); history is nice-to-have (`CONTINUE`). |
| Response fields? | Rename and restructure the core fields, translate the codes, format dates. |

### Step 2: the flow row

```sql
INSERT INTO gw_flow (code, name, http_method, path_pattern)
VALUES ('ACCOUNT_OVERVIEW', 'Account overview', 'GET', '/v2/accounts/{accountNo}/overview');
```

Everything else takes its default: status 200, no schema, default error handler, audit as configured globally, enabled.

### Step 3: the step rows

```sql
INSERT INTO gw_flow_step (flow_id, name, step_order, target_system, http_method, path_template)
SELECT id, 'account', 1, 'CORE_BANKING', 'GET', '/core/accounts/{acc}'
FROM gw_flow WHERE code = 'ACCOUNT_OVERVIEW';

INSERT INTO gw_flow_step (flow_id, name, step_order, target_system, http_method, path_template, on_failure)
SELECT id, 'history', 1, 'CORE_BANKING', 'GET', '/core/accounts/{acc}/history', 'CONTINUE'
FROM gw_flow WHERE code = 'ACCOUNT_OVERVIEW';
```

The step `name` matters: later rules read a step's result as `$.steps.<name>...`.

### Step 4: what each call sends (`STEP_REQUEST` rules)

Each `{acc}` in a `path_template` needs a `PATH` rule. The `account` call also forwards a channel header, with a default when the client sends none.

Below, each rule is a separate INSERT so it's easy to read. The script [`examples/account-overview.sql`](examples/account-overview.sql) inserts the same rules in **one** statement per phase, using a `VALUES` list with a `step` column that picks the step by name. It also marks the `PATH` rules `required`. Use whichever style you prefer.

```sql
-- account: {acc} ← the accountNo path variable of the inbound URL
INSERT INTO gw_mapping_rule (flow_id, step_id, phase, seq, target_type, target_path, source_path)
SELECT f.id, s.id, 'STEP_REQUEST', 1, 'PATH', 'acc', '$.request.path.accountNo'
FROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id
WHERE f.code = 'ACCOUNT_OVERVIEW' AND s.name = 'account';

-- account: header X-Channel ← inbound header x-channel, or "MOBILE"
INSERT INTO gw_mapping_rule (flow_id, step_id, phase, seq, target_type, target_path, source_path, default_value)
SELECT f.id, s.id, 'STEP_REQUEST', 2, 'HEADER', 'X-Channel', '$.request.headers.x-channel', 'MOBILE'
FROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id
WHERE f.code = 'ACCOUNT_OVERVIEW' AND s.name = 'account';

-- history: {acc} and a fixed query parameter ?limit=3
INSERT INTO gw_mapping_rule (flow_id, step_id, phase, seq, target_type, target_path, source_path)
SELECT f.id, s.id, 'STEP_REQUEST', 1, 'PATH', 'acc', '$.request.path.accountNo'
FROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id
WHERE f.code = 'ACCOUNT_OVERVIEW' AND s.name = 'history';

INSERT INTO gw_mapping_rule (flow_id, step_id, phase, seq, target_type, target_path, constant_value)
SELECT f.id, s.id, 'STEP_REQUEST', 2, 'QUERY', 'limit', '3'
FROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id
WHERE f.code = 'ACCOUNT_OVERVIEW' AND s.name = 'history';
```

### Step 5: what the client gets (`FLOW_RESPONSE` rules)

Response rules have **no** `step_id`. They read the step results from `$.steps.<name>.body`:

| seq | target | source | extra |
|---|---|---|---|
| 1 | `$.account.number` | `$.steps.account.body.acctNo` | |
| 2 | `$.account.holder` | `$.steps.account.body.acctName` | |
| 3 | `$.account.status` | `$.steps.account.body.statusCd` | lookup `ACCOUNT_STATUS` (A→ACTIVE) |
| 4 | `$.account.balance` | `$.steps.account.body.availBal` | converter `DECIMAL_SCALE:2` (text → number) |
| 5 | `$.recent[*].date` | `$.steps.history.body.items[*].trxDt` | converter `DATE_FORMAT:yyyyMMdd:dd/MM/yyyy` |
| 6 | `$.recent[*].amount` | `$.steps.history.body.items[*].amt` | converter `TO_NUMBER` |
| 7 | `$.recent[*].direction` | `$.steps.history.body.items[*].dc` | lookup `DEBIT_CREDIT` |
| 8 | `$.historyStatus` | `$.steps.history.outcome` | SUCCESS / FAILED / … |
| 9 | `$.requestedBy` | `$.request.headers.x-user-id` | default `anonymous` |
| 10 | header `X-Data-Source` | | constant `CORE_BANKING` |

One row as an example; the full set is in the script:

```sql
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path, lookup_code)
SELECT id, 'FLOW_RESPONSE', 3, 'BODY', '$.account.status', '$.steps.account.body.statusCd', 'ACCOUNT_STATUS'
FROM gw_flow WHERE code = 'ACCOUNT_OVERVIEW';
```

`[*]` maps arrays element by element. Rules 5–7 each fill one field of every element of `recent`.

### Step 6: reload and call it

```bash
$ make reload
{"flows":4,"loadedAt":"2026-10-08T07:52:00.805924Z"}

$ curl -i localhost:8080/api/v2/accounts/1001/overview -H 'X-User-Id: teller-07'
HTTP/1.1 200
X-Data-Source: CORE_BANKING
{"account":{"number":"1001","holder":"BUDI SANTOSO","status":"ACTIVE","balance":1500000.00},
 "recent":[{"date":"01/10/2026","amount":150000.00,"direction":"CREDIT"},
           {"date":"03/10/2026","amount":25000.50,"direction":"DEBIT"}],
 "historyStatus":"SUCCESS","requestedBy":"teller-07"}
```

Account `2002` has no history in the stub, so its history call fails (HTTP 404). Because that step is `CONTINUE`, the flow still succeeds. `recent` is simply absent and `historyStatus` says what happened:

```bash
$ curl localhost:8080/api/v2/accounts/2002/overview
{"account":{"number":"2002","holder":"SITI AMINAH","status":"ACTIVE","balance":250000.00},
 "historyStatus":"FAILED","requestedBy":"anonymous"}
```

**See it in the API docs.** With `gateway.docs.enabled: true` in `application.yml` (or `GATEWAY_DOCS_ENABLED=true make run`), the new endpoint is on **http://localhost:8080/docs** right after the reload. The docs show:
- the path parameters from `path_pattern`;
- the query parameters and headers that your rules read, marked required when a `required` rule reads them;
- the request body from `request_schema_code`, or, without a schema, the `$.request.body...` fields your rules read;
- the response body from `response_schema_code`, or the fields your `FLOW_RESPONSE` rules write.

Add a JSON schema if you want types and descriptions in the docs, not just field names.

### Step 7: change something

Change the date format, reload, and the next request uses the new rule:

```sql
UPDATE gw_mapping_rule SET converter = 'DATE_FORMAT:yyyyMMdd:yyyy-MM-dd' WHERE target_path = '$.recent[*].date';
```

```bash
$ make reload && curl -s localhost:8080/api/v2/accounts/1001/overview
... "recent":[{"date":"2026-10-01",...},{"date":"2026-10-03",...}] ...
```

### Step 8: what a mistake looks like

Suppose three mistakes are made at once: a converter with a missing argument, a condition that reads a step which hasn't run yet, and an unknown target system. The reload is rejected and lists all three; the previous config keeps serving traffic:

```bash
$ make reload
{"errors":[
  "mapping rule 36 of flow 'ACCOUNT_OVERVIEW': converter 'PAD_LEFT:x': PAD_LEFT expects 2 argument(s), got 1",
  "flow 'ACCOUNT_OVERVIEW' step 'account' condition_expr: references step 'history' which does not run before it",
  "flow 'ACCOUNT_OVERVIEW' step 'history': target_system 'CORE' is not configured (gw_target_system or gateway.target-systems)"]}
HTTP 422

$ curl -o /dev/null -w '%{http_code}' localhost:8080/api/v2/accounts/1001/overview
200
```

At **startup**, the same errors stop the application from starting, so a broken config never serves traffic.

### Step 9: remove it

Steps and rules are deleted with their flow:

```sql
DELETE FROM gw_flow WHERE code = 'ACCOUNT_OVERVIEW';
```

Then run `make reload`. To switch a flow off without deleting it, use `UPDATE gw_flow SET enabled = false WHERE code = '...'`.

---

## 3. Reference

### 3.1 `gw_flow`

| Column | Required | Default | Meaning |
|---|---|---|---|
| `code` | ✔ | | Unique ID of the flow (appears in logs and audit) |
| `name` | | | Description |
| `http_method` | ✔ | | `GET`, `POST`, `PUT`, `PATCH`, `DELETE` |
| `path_pattern` | ✔ | | Starts with `/`, relative to `/api`. `{name}` captures a segment into `$.request.path.name`. When several patterns match, the most specific wins (`/accounts/me` before `/accounts/{id}`). Two flows with the same method and pattern are rejected. |
| `request_schema_code` | | | `gw_json_schema.code` that validates the request body → `400 GW-400-SCHEMA` (only the first error is reported) |
| `response_schema_code` | | | Validates the final response body → `500 GW-500-RESPONSE-SCHEMA` |
| `schema_validation` | | `BOTH` (null) | Which schemas are checked at run time: `BOTH`, `REQUEST` (only `request_schema_code`), `RESPONSE` (only the steps' `response_schema_code` and this flow's `response_schema_code`) or `NONE`. A schema that is not checked is still used for mapping in Studio, OpenAPI and the API spec. A step can override it for its own response with `response_validation`. |
| `request_handler` | | | `MessageHandler` bean run before the steps; can short-circuit ([§5.2](#52-messagehandler-headers--body)) |
| `response_handler` | | | `MessageHandler` bean run on the final response |
| `error_handler` | | `defaultErrorHandler` | `ErrorHandler` bean that builds error responses ([§5.3](#53-errorhandler-error-responses)) |
| `success_status` | | `200` | HTTP status of a successful response |
| `timeout_ms` | | `gateway.default-flow-timeout-ms` (30000) | Limit for the whole flow → `504 GW-504-FLOW` |
| `audit_mode` | | `INHERIT` | `INHERIT` (follow `gateway.audit.enabled`), `ON`, `OFF` |
| `enabled` | | `true` | `false` = the route does not exist (404) |
| `application_code` | ✔ | `DEFAULT` | `gw_application.code` of the application the flow belongs to ([§3.1a](#31a-gw_application)) |
| `request_validation` | | | JSON: checks on the request, their order against the schema, and the request schema picked by a field's value ([§4.1a](#41a-check-fields-first-and-pick-the-schema-by-a-field)) → `400 GW-400-VALIDATION` |
| `service_code` | ✔ | | SNAP service code, up to 4 characters, unique within the application; must match `gateway.snap.service-code-pattern` (application.yml: `[0-9A-Z]{2}[a-z]?`). The first two characters go into a SNAP `responseCode` ([§4.19](#419-snap-responses-bank-indonesia)) |

### 3.1a `gw_application`

Every flow belongs to an application, so one application's configuration can be extracted and applied elsewhere.

| Column | Required | Meaning |
|---|---|---|
| `code` | ✔ | Unique ID, capitals, digits and `_` (e.g. `CORE_BANKING_API`) |
| `name` | | Display name |
| `description` | | Free text |

`DEFAULT` exists from the start; flows created before applications existed belong to it. In Studio, **+ New flow** asks for the application first.

**Export** (Studio → Flows → an application → Export, or `GET /studio/api/applications/{code}/export?format=json|sql|liquibase` with `X-Admin-Token`) contains the application, its flows with their steps and mapping rules, and the shared target systems (with headers), lookups, JSON schemas and storages those flows use:

| Format | Use |
|---|---|
| `json` | Studio → Flows → **Import…** on another gateway (loaded as unsaved changes, saved with Save & reload) |
| `sql` | A script for this gateway's database type (PostgreSQL or Oracle); run it in one transaction, then reload |
| `liquibase` | A changelog using the `tbl.*` table name properties; include it from `db.changelog-master.xml` |

Applying an export replaces the application and its flows (also a flow with the same code in another application). Shared items are only added when the target does not have them; existing ones are left as they are, so an export never changes what other applications use. Secrets written as plain text (TLS store passwords, storage keys, credential-like target headers) become `${NAME}` placeholders; set those environment variables on the target. Handler and codec beans, and target systems, SQL datasources and storages from `application.yml`, are not exported; the file lists them under "requires".

**Export selected flows** (Studio → Flows → tick flows → Export only these, or `GET /studio/api/flows/export?codes=A,B&format=json|sql|liquibase`) is the same in the same three formats, but carries only the chosen flows. Applying it deletes and re-inserts just those flow codes (`WHERE code IN (...)`); the other flows of their applications are not touched. Their applications are shared items too: added when missing, never replaced. Use it to promote one new or changed flow to UAT without the rest of its application. The JSON format is `json-gateway-flows`; **Import…** recognises both kinds.

To deploy an export with Liquibase, put it in `src/main/resources/db/changelog/changes/flows/`; `db.changelog-master.xml` includes that folder as a whole (`includeAll`), so nothing else changes. `scripts/flow-changelog.sh` does it and names the file `<yyyyMMdd-HHmmss>_<codes>.xml` after the export time (the folder is applied in file-name order):

```bash
scripts/flow-changelog.sh add ~/Downloads/FLOWS_TRADE_CALLBACK_20261109-1545.xml   # a file from the Studio button
scripts/flow-changelog.sh export TRADE_CALLBACK,OTHER_FLOW                         # straight from a running Studio
# same with make: make add-flow-changelog FILE=... / make export-flows CODES=... [STUDIO_URL=...]
```

`export` uses `STUDIO_URL` (default `http://localhost:8080`) and `ADMIN_TOKEN`; adding the same export twice is refused. On the next start Liquibase applies the file, records it in `gw_db_changelog` and never runs it again. Each export has new changeSet ids (they end with a timestamp), so exporting a flow again after an edit gives a changelog that applies again. Change flows only in the source environment: anything edited directly in the target is overwritten by the next export of that flow.

### 3.2 `gw_flow_step`

| Column | Required | Default | Meaning |
|---|---|---|---|
| `flow_id` | ✔ | | Owning flow |
| `name` | ✔ | | Letters, digits, `_`, `-`; unique within the flow. Results are at `$.steps.<name>`. |
| `step_order` | ✔ | | ≥ 1. Groups run in ascending order; **steps with the same number run in parallel**. |
| `target_system` | ✔ | | `gw_target_system.code` (or a key under `gateway.target-systems` in `application.yml`). For a database query step: a datasource of `gateway.sql.datasources` ([§4.17](#417-query-a-database)). |
| `http_method` | ✔ (HTTP steps) | | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`. Empty for a database query step. |
| `path_template` | ✔ (HTTP steps) | | Starts with `/`, appended to the target's `base-url`. Every `{var}` needs a `PATH` rule. Empty for a database query step. |
| *(file storage)* | | | When `target_system` names a storage of `gateway.storages`, the step is a **file storage step**: `http_method` `PUT` (store) or `DELETE`, `path_template` the object key ([§4.18](#418-file-uploads-local-storage-and-s3)). |
| `sql_text` | | | Makes this a **database query step**: one SQL statement with `:name` parameters, run on the `target_system` datasource instead of an HTTP call ([§4.17](#417-query-a-database)). |
| `condition_expr` | | | Run only when true; otherwise the outcome is `SKIPPED` ([§3.6](#36-expressions-condition_expr-success_expr)) |
| `success_expr` | | | Checked after a 2xx response; false → `DOWNSTREAM_BUSINESS_ERROR` |
| `on_failure` | | `STOP` | `STOP`: end the flow with an error. `CONTINUE`: record the failure and carry on. |
| `response_example` | | | An example of what the downstream answers (JSON, as the response rules see it). Documentation only: Gateway Studio shows its fields in the mapping context so they can be dragged onto rules |
| `next_on_success` | | next group | Where to go after a success: `END` (stop, build the response), `FAIL` (end with the error of the failure that led to this branch) or the name of a **later** step to jump to ([§4.11a](#411a-branch-on-success-or-failure)) |
| `next_on_failure` | | `on_failure` | Where to go after a failure: `END` or the name of a later step. The failure is then handled (`on_failure` is not used) |
| `timeout_ms` | | target `read-timeout-ms`, else `gateway.default-step-timeout-ms` (10000) | Read timeout → `504 GW-504-DOWNSTREAM` |
| `response_schema_code` | | | Validates the downstream response body → `502 GW-502-INVALID-RESPONSE` |
| `response_validation` | | `INHERIT` (null) | Whether `response_schema_code` is checked: `INHERIT` (as the flow's `schema_validation` says), `ON` (always) or `OFF` (never; the schema still serves mapping and docs) |
| `request_handler` | | | `MessageHandler` run after the request is mapped, before sending |
| `response_handler` | | | `MessageHandler` run on a 2xx response (already decoded to JSON), before schema check and storing |
| `body_codec` | | target's `body_codec`, else `jsonCodec` | Wire format of this call: `jsonCodec`, `xmlCodec`, `soapCodec`, `soap12Codec` or a custom `BodyCodec` bean ([§4.15](#415-xml-or-soap-downstream)). Wins over the target system's. |
| `enabled` | | `true` | `false` = the step and its rules are ignored |

### 3.3 `gw_mapping_rule`

| Column | Required | Meaning |
|---|---|---|
| `flow_id` | ✔ | Owning flow |
| `step_id` | for `STEP_REQUEST` | Step whose request this builds. Must be NULL for `FLOW_RESPONSE`. |
| `phase` | ✔ | `STEP_REQUEST` (what a step sends) or `FLOW_RESPONSE` (what the client receives) |
| `seq` | ✔ | Order of application within the step/response. A later rule writing the same target overwrites. |
| `target_type` | default `BODY` | `BODY`, `HEADER`, `QUERY`, `PATH`, `STATUS`, `COPY`. `FLOW_RESPONSE` allows only `BODY`, `HEADER`, `STATUS` (the HTTP status, [§4.11d](#411d-pass-the-backends-http-status-through-success-and-failure)), `FILE` and `COPY`; steps don't allow `STATUS`. `COPY` passes a field through unchanged ([§4.3a](#43a-pass-chosen-fields-through-copy)); `REMOVE` deletes a field or header after the other rules ([§4.3b](#43b-remove-fields-and-headers-remove)). HTTP calls, transforms and responses allow both, database and file steps don't. |
| `target_path` | ✔ | `BODY`: a path like `$.a.b`. `COPY`: where the field is inside its body (`$.steps.x.body.a.b` → `$.a.b`). `REMOVE`: a body field (`$.a.b`, `$.items[*].x`) or a header name. Otherwise the plain header / query parameter / path variable name. |
| `source_path` | one of | Where the value comes from ([§3.3.1](#331-what-a-rule-can-read)) |
| `constant_value` | one of | A fixed value ([§3.3.3](#333-literal-values)) |
| `default_value` | | Used when the source is missing or null |
| `lookup_code` | | Translate the value through `gw_lookup_entry` |
| `converter` | | Format/convert the value ([§3.3.5](#335-converters)) |
| `field_handler` | | `FieldHandler` bean for custom logic ([§5.1](#51-fieldhandler-one-field)) |
| `required` | default `false` | Missing after default/lookup/converter/handler → error (instead of omitting the field) |
| `error_map_code` | | Take the value from this `gw_error_map` instead of `source_path` / `constant_value` ([§3.5a](#35a-gw_error_map)) |
| `error_map_where` | with `error_map_code` | JSON conditions: `[{"field": "errorCode", "source": "$.steps.x.body.errorCode"}, {"field": "service", "value": "trade"}]` |
| `error_map_output` | with `error_map_code` | The field of the matching entry that becomes the value, e.g. `generalMessage` |
| `error_map_fill` | default `false` | Fill the `{name}` placeholders in the output with what template conditions captured |
| `error_map_index` | default `0` | Which of several matching entries to take: `0` = the first (best) match, `1` = the next, … No entry at that index → `default_value` |

Set exactly one of `source_path` / `constant_value`. The exceptions are a rule with a `field_handler`, which may have neither, and a rule with an `error_map_code`, which must have neither.

#### 3.3.1 What a rule can read

```
$.request.headers.<name>       inbound HTTP header, name in lower case     $.request.headers.x-user-id
$.request.path.<var>           {var} captured by path_pattern               $.request.path.accountNo
$.request.query.<name>         query parameter (first value)                $.request.query.limit
$.request.body...              inbound JSON body                            $.request.body.customer.name
$.steps.<step>.outcome         SUCCESS | FAILED | SKIPPED | TIMEOUT
$.steps.<step>.status          downstream HTTP status (absent if no response)
$.steps.<step>.headers.<name>  downstream response header, lower case
$.steps.<step>.body...         downstream JSON body ({} if empty)
$.steps.<step>.errorType       error type when the step failed
$.correlationId                request correlation ID
```

**A step may only read steps with a lower `step_order`.** The response may read any step. A skipped or failed step can still be read; check `outcome` first if needed.

#### 3.3.2 Path syntax

| Syntax | Example | Meaning |
|---|---|---|
| `$` | `$` | the root (as a target: merge an object into the root, or make the whole body an array) |
| `.name` | `$.customer.name` | object field (letters, digits, `_`, `-`) |
| `['name']` | `$['first name']` | object field with other characters |
| `[n]` | `$.items[0].id` | array element |
| `[*]` | `$.items[*].id` | every array element |

Writing creates missing objects and arrays automatically: `$.data.account.no` produces `{"data":{"account":{"no":...}}}`.

#### 3.3.3 Literal values

`constant_value`, `default_value` and lookup `target_value` are **parsed as JSON when valid, otherwise used as text**:

| You write | You get |
|---|---|
| `MOBILE` | `"MOBILE"` (text) |
| `00` | `"00"` (text: not valid JSON) |
| `123` | `123` (number) |
| `"123"` | `"123"` (text: quoted JSON string) |
| `12.50` | `12.50` (number, exact) |
| `true` | `true` (boolean) |
| `{"a":1}` | an object |

#### 3.3.4 Rule evaluation order

For each rule, in `seq` order:

1. **value**: `constant_value`, or read `source_path`, or the `error_map_output` field of the first `error_map_code` entry matching `error_map_where`
2. **default**: if the value is missing or `null`, use `default_value`
3. **lookup**: if `lookup_code` is set, translate
4. **converter**: if `converter` is set, convert
5. **field handler**: if `field_handler` is set, call it
6. **required**: if the value is still missing, raise an error when `required`, otherwise **skip the rule** (the field is omitted)
7. **write** the value to the target

`HEADER`, `QUERY` and `PATH` values are written as text. **Mark `PATH` rules `required`**: a missing path variable otherwise becomes an empty URL segment.

**Arrays.** With `[*]` in the source, steps 2–6 run for every element:
- **Target also has `[*]`** (the same number of them): elements map by position. `items[*].price` → `detail[*].harga`.
- **Target has no `[*]`**: the values are collected into one array. `items[*].price` → `$.prices` gives `[10,20]`.
- An empty source array produces an empty target array. A missing source array writes nothing (or raises an error if the rule is `required`).

**One specific item (filter).** `[field='value']` picks the items whose field equals the value; join several fields with `&&`, all must match:

| seq | source_path | target_path | |
|---|---|---|---|
| 1 | `$.request.body.parties` | `$.parties` | copy the list first |
| 2 | `$.steps.swiftcode.body.code` | `$.parties[role='ADVISING_BANK' && country='SG'].swift` | set `swift` in the matching party only |
| 3 | `$.request.body.parties[role='APPLICANT'].name` | `$.applicantName` | read one party's field |

- **Target filter**: looks at the body **built so far**, so an earlier rule (or a `COPY`) must have written the list. Every matching item is updated; a missing field is added. No match writes nothing (an error if the rule is `required`), and no item is created. The rule takes one value: its source cannot use `[*]`.
- **Source filter**: gives the **first** match (also for `HEADER`, `QUERY`, `PATH` and `STATUS`); no match counts as missing, so `default_value` and `required` apply. With `[*]` in the target it gives a list of the matches: `$.request.body.parties[role='ADVISING_BANK'].name` → `$.banks[*].name`.
- The value is text in single or double quotes (`[filename="sample.pdf"]`; double the quote to write one inside), a number, `true` or `false`, compared exactly; the field may be nested (`[bank.code='X']`). It cannot be another field.
- `REMOVE` takes filters too (`$.parties[role='X'].swift`, or `$.parties[role='X']` for the whole item); `COPY` rules and body templates do not.

**Copy a whole object.** `target_path = $` with an object source merges every field into the target. Rules with a higher `seq` can then override single fields.

**A list as the whole body (root array).** When the downstream answers with a JSON array, or the client response must be one (a response schema with `"type": "array"`), write to `$` itself:

| target_path | source_path | Client gets |
|---|---|---|
| `$` | `$.steps.list.body` | the downstream array as is |
| `$[*].id` | `$.steps.list.body[*].guaranteeId` | `[{"id":"G1"},{"id":"G2"}]` (more `$[*].x` rules add fields to the same elements) |
| `$` | `$.steps.list.body[*].guaranteeId` | `["G1","G2"]` |

An empty downstream list gives `[]`. Rules that add object fields (`$.total`) cannot be mixed with an array body (`500 GW-500-MAPPING`); wrap it instead (`$.data[*].id`) if you need both. This works for step requests too (a POST whose body is an array). In Studio, give the step a response example that is an array (or use the last real response) so `steps.<name>.body[*]` shows its fields in the Mapping context.

#### 3.3.5 Converters

| Converter | Example | Input → output |
|---|---|---|
| `TO_STRING` | `TO_STRING` | `12` → `"12"` |
| `TO_NUMBER` | `TO_NUMBER` | `"12.50"` → `12.50`, `"7"` → `7` |
| `TO_BOOLEAN` | `TO_BOOLEAN` | `"Y"`/`"1"`/`"true"`/`"yes"` → `true`, `"N"`/`"0"`/`"false"`/`"no"` → `false` |
| `TRIM` | `TRIM` | `"  x "` → `"x"` |
| `UPPER` / `LOWER` | `UPPER` | `"ab"` → `"AB"` |
| `PAD_LEFT:len:char` | `PAD_LEFT:12:0` | `12500` → `"000000012500"` |
| `PAD_RIGHT:len:char` | `PAD_RIGHT:5: ` | `"ab"` → `"ab   "` |
| `SUBSTRING:begin[:end]` | `SUBSTRING:0:6` | `"abcdefgh"` → `"abcdef"` (out-of-range is clamped) |
| `DATE_FORMAT:in:out` | `DATE_FORMAT:yyyyMMdd:dd/MM/yyyy` | `"20261001"` → `"01/10/2026"` |
| `DECIMAL_SCALE:n` | `DECIMAL_SCALE:2` | `"10.005"` → `10.01`, `"10"` → `10.00` (half-up) |

In Gateway Studio, click a converter on a rule (or drop one onto it) to open the **converter editor**: pick the converter, fill in its arguments (date formats have a list of common ones: `ddMMyyyy`, `MMddyyyy`, `yyyy-MM-dd`, `dd/MM/yyyy`, …), and check the result in **Try it**, which runs the real converter on a sample value. It writes the spec, colons escaped, for you.

Write `\:` for a literal colon inside an argument: `DATE_FORMAT:yyyy-MM-dd'T'HH\:mm:HHmm`. Date patterns use Java `DateTimeFormatter` syntax. A value that can't be converted, such as `TO_NUMBER` of `"abc"`, raises a mapping error. Decimal numbers are always kept exact (`12500.50` never becomes `12500.5`).

### 3.4 `gw_lookup_entry`

| Column | Meaning |
|---|---|
| `lookup_code` | Table name, referenced by `gw_mapping_rule.lookup_code` (or a `LookupErrorHandler`) |
| `source_value` | Value to match, compared as text (number `51` matches `'51'`). `*` = fallback for anything not listed. |
| `target_value` | Replacement, parsed as a [literal](#333-literal-values) |

If nothing matches and there is no `*` row, the value passes through unchanged.

```sql
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('ACCOUNT_STATUS', 'A', 'ACTIVE');
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('ACCOUNT_STATUS', '*', 'UNKNOWN');
```

### 3.5a `gw_error_map`

A list of errors as one JSON array of objects, with any fields, e.g. one entry per error code of a backend:

```json
[
  {"service": "direct-trade", "httpStatus": 400, "errorCode": "VALIDATION_FAILED", "generalMessage": "Some of the data you entered is not valid."},
  {"service": "direct-trade", "httpStatus": 409, "errorCode": "ALREADY_DECIDED", "generalMessage": "This task has already been processed by another user."}
]
```

| Column | Meaning |
|---|---|
| `code` | Referenced by `gw_mapping_rule.error_map_code` |
| `description` | Free text (Studio) |
| `entries` | The JSON array; every element must be an object |

A rule with `error_map_code` gets its value from the map: of the **first** entry whose fields equal every condition in `error_map_where`, the field `error_map_output`. A condition compares an entry field with a context value (`source`, e.g. `$.steps.backbone.body.errorCode`; a failed step keeps its call there too, so error responses read it the same way) or with a constant (`value`). Values are compared as text, so `409` matches `"409"`. When no entry matches (or a `source` is missing), the value is missing and the rule's `default_value` applies; lookup, converter, field handler and `required` then work as for any rule. Several entries may share a code (e.g. one per message); match on more fields when the output differs between them.

**Template conditions.** A condition with `"match": "template"` treats the entry's field as a template: its text must match literally (characters such as `(`, `.` or `?` are plain text), and each `{name}` in it matches any text. Use it for messages that contain values, e.g. the entry `"message": "Aplikasi {applicationNo} tidak dalam status DRAFT."` matches the backend's `Aplikasi LC-2026-0042 tidak dalam status DRAFT.`. Several entries can match: they are ordered by their fixed template text, most first (so a specific message comes before a catch-all such as `{workflow message}`), then by their order in the map, and `error_map_index` picks one (`0`, the default, is the best match; without template conditions the order is simply the map's). Spaces around the value and the template are ignored. With `error_map_fill`, the placeholders in the output get the captured values: `"messageEn": "Application {applicationNo} is not in DRAFT status."` becomes `Application LC-2026-0042 is not in DRAFT status.` (placeholders that captured nothing stay as they are).

```json
[{"field": "httpStatus", "source": "$.steps.backbone.status"},
 {"field": "errorCode",  "source": "$.steps.backbone.body.errorCode"},
 {"field": "message",    "source": "$.steps.backbone.body.message", "match": "template"}]
```

**Debugging.** Every error map lookup is logged at INFO with the call's correlation ID, so it shows under **Logs** in Studio's audit trail (and in the log output): the condition values read, how many entries matched, which index was taken (and its position in the map) and the output, or why there was none:

```
error map TRADE for mapping rule 3 (error map TRADE -> $.messageEn): where httpStatus = '409', errorCode = 'INVALID_STATE', message ~ 'Aplikasi LC-1 tidak dalam status DRAFT.' -> 2 match(es), took index 0 (entry 1): messageEn = "Application {applicationNo} is not in DRAFT status."
```

Values longer than 200 characters are cut.

**Once for all flows of a backend.** With `snapErrorHandler`, the row `@errorMap` of `SNAP_ERR_<target system>` uses a map for every flow that calls that backend, with no rule in the flows ([§4.19](#419-snap-responses-bank-indonesia)).

In Studio: **Error maps** (paste the JSON; it shows the entries, the fields found and which flows use it); in a flow's **Mapping**, drag a map from **ERROR MAPS** onto a rule or use **+ Error map rule**, then pick the conditions (a field, `=`, a `$.` path or a constant) and the field to **take**.

```sql
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, default_value, error_map_code, error_map_where, error_map_output)
SELECT id, 'FLOW_RESPONSE', 2, 'BODY', '$.message', 'Your request cannot be processed right now.', 'BG_ERRORS',
       '[{"field": "errorCode", "source": "$.steps.backbone.body.errorCode"}]', 'generalMessage'
FROM gw_flow WHERE code = 'BG_PRESIGN_UPLOAD_DOCUMENT';
```

### 3.5 `gw_json_schema`

| Column | Meaning |
|---|---|
| `code` | Referenced by `request_schema_code` / `response_schema_code`, and by other schemas as `gw:<code>` |
| `schema_text` | JSON Schema, **draft 2020-12**. Checked when config is loaded; an invalid schema is a config error. |
| `description` | Free text |

Validation messages are returned to the client in `details`, e.g. `"$.amount: must have an exclusive minimum value of 0"`.

**Referencing another schema.** Inside `schema_text`, `{"$ref": "gw:CODE"}` stands for the whole schema with that `code`, and `{"$ref": "gw:CODE#/$defs/money"}` for a part of it (a JSON pointer starting with `/`, pointing to a schema; `#name` anchors are not supported). Codes and the `gw:` prefix are case-sensitive. Every `gw:` reference is checked when config is loaded: a code without a `gw_json_schema` row, or a fragment that points to nothing, is a config error. Schemas may reference each other in a cycle (a tree of `children`, for example). When a schema is validated (see `schema_validation`), references follow the standard JSON Schema rules; with `oneOf` the body must match **exactly one** option, with `anyOf` at least one.

**A router's request: one of its sub-routes' bodies.** A flow whose steps call other flows of this gateway (sub-routes) can document its body as "one of" theirs, reusing their schemas instead of copying them:

```sql
-- the sub-routes' own schemas (already used by their flows)
INSERT INTO gw_json_schema (code, schema_text) VALUES ('TRANSFER_REQUEST',
 '{"type":"object","required":["fromAccount","amount"],
   "properties":{"fromAccount":{"type":"string"},"amount":{"type":"number"}}}');
INSERT INTO gw_json_schema (code, schema_text) VALUES ('TOPUP_REQUEST',
 '{"type":"object","required":["phoneNo","amount"],
   "properties":{"phoneNo":{"type":"string"},"amount":{"type":"number"}}}');

-- the router's schema: one of them
INSERT INTO gw_json_schema (code, schema_text) VALUES ('PAYMENT_REQUEST',
 '{"oneOf":[{"$ref":"gw:TRANSFER_REQUEST"},{"$ref":"gw:TOPUP_REQUEST"}]}');

-- validation stays with the sub-routes; the router's schema documents it
INSERT INTO gw_flow (code, name, http_method, path_pattern, request_schema_code, schema_validation)
VALUES ('PAYMENT', 'Payment router', 'POST', '/v1/payments', 'PAYMENT_REQUEST', 'NONE');
```

Swagger (`/docs`) shows the body as one of `TRANSFER_REQUEST` / `TOPUP_REQUEST` (each a named schema under `components`), and Studio's API specification lists every option with its fields and an example.

### 3.6 Expressions (`condition_expr`, `success_expr`)

Write `${path}` to read from the context; the path is written without the leading `$.`:

```
${steps.inquiry.body.status} == 'ACTIVE'
${request.body.amount} > 0 and ${request.body.currency} == 'IDR'
${steps.debit.body.responseCode} == '00'
not ${request.body.vip} or ${steps.check.status} == 200
${request.body.account} matches '[0-9]{10}'
${request.body.note} == null
${request.headers['x-channel']} != 'ATM'
```

| Allowed | Not allowed (rejected at load) |
|---|---|
| `== != < > <= >=`, `and or not`, `+ - * / %`, `? :`, `?:`, `matches`, literals `'text'` `12` `1.5` `true` `null` | method calls (`'a'.length()`), `T(...)`, `new`, `@bean`, property access on values (`${x}.size`), lists `{1,2}`, assignment |

Values arrive as text, numbers, booleans, or `null` when missing. **Numeric comparisons need JSON numbers.** `"1500000.00"` (in quotes) is text, and `> 100` on it fails at runtime. Compare text with text, or ask the provider for numbers.

**Arrays.** `[*]` reads every item of an array, `[field='value']` only the items whose field equals the value:

```
${request.body.parties[*].role} == 'ADVISING_BANK'                  one of the parties is an advising bank
${request.body.parties[*].role} != 'ADVISING_BANK'                  none of them is
${request.body.parties[role='ADVISING_BANK'].country} == 'ID'       the advising bank is in ID
${request.body.items[*].amount} > 1000                              at least one amount is above 1000
```

- `==`, `<`, `<=`, `>`, `>=` and `matches` are true when **at least one** item satisfies them; `!=` is the opposite of `==`: true when **no** item equals.
- Each `[*]` is checked on its own: `${request.body.parties[*].role} == 'ADVISING_BANK' && ${request.body.parties[*].country} == 'ID'` is also true when two different parties match. Use a filter to check the same item.
- A filter value is text in single or double quotes (double the quote to write one inside), a number, `true` or `false`; the field may be nested (`[bank.code='X']`). The value cannot contain `}`.
- A missing or empty array, or a filter that keeps nothing, counts as `null`: `== 'X'`, `<`, `>` and `matches` are false, `== null` and `!= 'X'` are true.
- An array path must be compared directly with one value. Arithmetic on it, `? :`, or an array path on both sides is rejected on load.
- Join several fields with `&&` to check them on the same item: `${request.body.parties[role='ADVISING_BANK' && country='ID']} != null`. Mapping rules take the same filters ([§3.3.4](#334-rule-evaluation-order)).

- `condition_expr` can read steps from **earlier** groups.
- `success_expr` can also read **its own step**. It is checked after a 2xx response is stored, so `${steps.<self>.body...}` works.

### 3.7 What a step sends

- **URL**: target `base-url` + `path_template`, with `{var}` replaced (URL-encoded) by `PATH` rules, plus `?name=value` from `QUERY` rules.
- **Headers**:
  - The target system's fixed headers (`gw_target_system_header`, or `static-headers` in application.yml).
  - Then `HEADER` rules (these win).
  - Then the step `request_handler`.
  - Always added: `X-Correlation-Id`, plus `Accept` and (when a body is sent) `Content-Type` of the step's body codec unless already set: `application/json` by default, `application/xml` for `xmlCodec`, `text/xml` for `soapCodec`.
- **Body**: the JSON built by `BODY` rules (`{}` if there are none), encoded by the step's body codec (sent as is for JSON, converted for XML / SOAP). It is never sent for `GET`. For `DELETE` it is sent only when not empty.

### 3.8 How a step ends

| Situation | outcome | Error type (with `on_failure=STOP`) |
|---|---|---|
| 2xx, body empty or JSON, schema OK, `success_expr` true or unset | `SUCCESS` | |
| `condition_expr` false | `SKIPPED` | |
| Non-2xx response | `FAILED` | `DOWNSTREAM_HTTP_ERROR` |
| 2xx but body is not JSON (or cannot be decoded by the step's body codec), or fails `response_schema_code` (when checked: `response_validation` / the flow's `schema_validation`) | `FAILED` | `DOWNSTREAM_INVALID_RESPONSE` |
| Request body cannot be encoded by the body codec (e.g. XML with two root fields) | `FAILED` | `MAPPING_ERROR` |
| `success_expr` false | `FAILED` | `DOWNSTREAM_BUSINESS_ERROR` |
| Read timeout | `TIMEOUT` | `DOWNSTREAM_TIMEOUT` |
| Cannot connect | `FAILED` | `DOWNSTREAM_CONNECTION` |
| Mapping / handler failed | `FAILED` | `MAPPING_ERROR` / `HANDLER_ERROR` |

The result (`outcome`, `status`, `headers`, `body`) is stored in `$.steps.<name>` for **every** outcome. For a failed step, the audit trail also records **why** (`gw_audit_step.error_message`: the error type, message and details, e.g. `DOWNSTREAM_BUSINESS_ERROR: success_expr of step 'debit' is false`), and the step's log line ends with `error=...`, so a `FAILED` next to a 201 is never a mystery. A failed step's body holds the downstream error payload, which later rules and error handlers can read. When a `STOP` step fails inside a parallel group, the other steps of that group are cancelled.

### 3.9 Error responses

Without a custom `error_handler`, errors look like this:

```json
{ "errorCode": "GW-502-DOWNSTREAM", "errorMessage": "Downstream call failed",
  "correlationId": "…", "step": "debit", "details": ["…"] }
```

`step` and `details` appear only when relevant.

| Error type | Status | errorCode |
|---|---|---|
| `ROUTE_NOT_FOUND` | 404 | `GW-404-ROUTE` |
| `INVALID_JSON` | 400 | `GW-400-JSON` |
| `REQUEST_SCHEMA_INVALID` | 400 | `GW-400-SCHEMA` |
| `REQUEST_VALIDATION_FAILED` (a `request_validation` check, or no schema for the value) | 400 | `GW-400-VALIDATION` |
| `MAPPING_ERROR` from a `$.request.*` source (the client's fault) | 400 | `GW-400-MAPPING` |
| `MAPPING_ERROR` otherwise | 500 | `GW-500-MAPPING` |
| `DOWNSTREAM_HTTP_ERROR` | 502 | `GW-502-DOWNSTREAM` |
| `DOWNSTREAM_BUSINESS_ERROR` | 422 | `GW-422-BUSINESS` |
| `DOWNSTREAM_CONNECTION` | 502 | `GW-502-CONNECTION` |
| `DOWNSTREAM_INVALID_RESPONSE` | 502 | `GW-502-INVALID-RESPONSE` |
| `DOWNSTREAM_TIMEOUT` | 504 | `GW-504-DOWNSTREAM` |
| `FLOW_TIMEOUT` | 504 | `GW-504-FLOW` |
| `HANDLER_ERROR` | 500 | `GW-500-HANDLER` |
| `RESPONSE_SCHEMA_INVALID` | 500 | `GW-500-RESPONSE-SCHEMA` |
| `INTERNAL` | 500 | `GW-500-INTERNAL` |

Every response, error or not, carries the `X-Correlation-Id` header. The ID is taken from the request when it is safe (up to 64 characters of `A-Z a-z 0-9 . _ : -`), otherwise generated.

### 3.10 Audit

When audit is on for a flow, every request writes one `gw_audit_transaction` row, plus one `gw_audit_step` row per step, including skipped and cancelled ones. Payloads and headers are stored with sensitive fields masked (`gateway.masking.fields`): `request_headers` / `response_headers` (JSON objects) hold what the client sent and got, and per step what was sent downstream and what came back. A failed step's `error_message` says why it failed ([§3.8](#38-how-a-step-ends)); Studio's audit trail shows it on the step. Writing is asynchronous and never slows down or fails a request.

```sql
SELECT correlation_id, flow_code, client_status, error_code, duration_ms
FROM gw_audit_transaction ORDER BY id DESC FETCH FIRST 10 ROWS ONLY;
```

**Partitions.** Both audit tables are partitioned by time, so a large audit trail stays fast to write and old data can be removed instantly by dropping whole partitions instead of running `DELETE`. `gw_audit_transaction` is partitioned by `started_at`. `gw_audit_step` is partitioned by `transaction_started_at`, its transaction's start time, so a transaction and its steps are always in partitions covering the same period. Join them on both columns so the database reads one partition only:

```sql
SELECT s.step_name, s.outcome, s.http_status
FROM gw_audit_step s JOIN gw_audit_transaction t
  ON t.id = s.transaction_id AND t.started_at = s.transaction_started_at
WHERE t.correlation_id = ? AND t.started_at >= ?;   -- a time range lets the database skip the other partitions
```

| Setting (`gateway.audit.partition.*`) | Default | Meaning |
|---|---|---|
| `interval` (`GATEWAY_AUDIT_PARTITION_INTERVAL`) | `MONTH` | `DAY` or `MONTH`: the period one partition covers. Changing it later is fine: existing partitions are kept, and new ones fill the gaps. |
| `premake` | `3` | PostgreSQL: partitions created ahead of the current one |
| `retention` (`GATEWAY_AUDIT_RETENTION`) | empty | e.g. `6m`, `90d`, `1y`. Partitions that end before now minus this are dropped with their rows. Empty keeps everything. |
| `maintenance-cron` (`GATEWAY_AUDIT_MAINTENANCE_CRON`) | `0 1 0 1 * *` | When partitions are checked (00:01 on the 1st of each month; Spring cron: second minute hour day month weekday). The check also runs at startup. With `DAY` partitions, use a daily cron such as `0 1 0 * * *`. |

The two databases work differently:
- **PostgreSQL** (declarative `PARTITION BY RANGE`): the gateway creates the partitions, named `<table>_p<yyyyMMdd>` after the day the period starts. If a row still finds no partition (for example after a clock jump), the writer creates the partition and writes the batch again.
- **Oracle** (`INTERVAL` partitioning): the database creates the partitions as rows arrive. The gateway only sets the interval and drops expired partitions. This needs the **Oracle Partitioning option**, which is separately licensed on Enterprise Edition.

Partition times are in the JVM time zone, the same zone the audit times are written in. Several gateway instances can maintain the partitions at the same time.

Changeset `015-audit-partitioning` re-creates both tables partitioned, and **drops the existing audit rows**. Its SQL comes from `AuditPartitionDdl`, and `liquibase updateSQL` prints it for DBAs who apply DDL themselves. If the tables are not partitioned (a DBA created them without partitions), the gateway leaves them alone.

### 3.11 `gw_target_system` / `gw_target_system_header`

**`gw_target_system`**: one row per downstream system.

| Column | Required | Default | Meaning |
|---|---|---|---|
| `code` | ✔ | | Name used in `gw_flow_step.target_system`, e.g. `CORE_BANKING` |
| `base_url` | ✔ | | `http(s)://host-or-ip:port[/base-path]`, no query string. May contain `${ENV_VAR}` / `${ENV_VAR:default}`. |
| `connect_timeout_ms` | | 3000 | TCP connect timeout |
| `read_timeout_ms` | | `gateway.default-step-timeout-ms` (10000) | Default read timeout for steps calling this system (a step's own `timeout_ms` wins) |
| `body_codec` | | `jsonCodec` | Wire format for every step calling this system: `xmlCodec`, `soapCodec`, `soap12Codec` or a custom `BodyCodec` bean ([§4.15](#415-xml-or-soap-downstream)). A step's own `body_codec` wins. |
| `enabled` | | `true` | `false` = row ignored (an `application.yml` definition with the same code is used, if any) |
| `tls_mode` | | `VERIFY` | Only for `https://` URLs ([§4.16](#416-https-downstream-certificates-and-keys)): `VERIFY` (JVM CAs + host name check), `INSECURE` (no checks, dev/test only) or `CUSTOM` (the stores below) |
| `tls_trust_store` | | | `CUSTOM`: the CA / self-signed certificate(s) to trust instead of the JVM CAs. PEM text, or a path to `.pem`/`.crt`, `.p12`/`.pfx` or `.jks`; `${...}` allowed |
| `tls_trust_store_password` | | | Password of a `.p12`/`.jks` trust store |
| `tls_key_store` | | | `CUSTOM`: client certificate + private key for mutual TLS. PEM (chain + key), or `.p12`/`.pfx`/`.jks` |
| `tls_key_store_password` | | | Password of the key store, or of an encrypted PEM key |

**`gw_target_system_header`**: fixed headers sent on every call to that system. A step's `HEADER` rules and `request_handler` can still override them.

| Column | Meaning |
|---|---|
| `target_code` | `gw_target_system.code`; deleting the system deletes its headers |
| `header_name` | e.g. `X-Channel-Id`, `X-Api-Key` |
| `header_value` | Text, or a `${...}` placeholder so secrets stay out of the database |

`${...}` placeholders are filled in when config is loaded or reloaded, from environment variables or application properties. An unknown placeholder without a default is a config error.

> **Access control.** Whoever can write these tables decides where the gateway sends traffic, and which environment values (`${...}`) go into outgoing headers. Grant write access to the config tables only to the people who administer the gateway.

---

## 4. Recipes

Each recipe shows only the rows that matter. The tutorial pattern `SELECT id ... FROM gw_flow WHERE code = '...'` fills in `flow_id` / `step_id`.

### 4.1 POST endpoint with request validation

```sql
INSERT INTO gw_json_schema (code, schema_text) VALUES ('PAYMENT_REQUEST',
 '{"type":"object","required":["account","amount"],
   "properties":{"account":{"type":"string","pattern":"^[0-9]{10}$"},
                 "amount":{"type":"number","exclusiveMinimum":0}}}');

INSERT INTO gw_flow (code, name, http_method, path_pattern, request_schema_code, success_status)
VALUES ('PAYMENT', 'Payment', 'POST', '/v1/payments', 'PAYMENT_REQUEST', 201);
```

### 4.1a Check fields first, and pick the schema by a field

`gw_flow.request_validation` adds checks to the inbound request and can pick the request schema by the value of a field. Example: `purpose` must be `new`, `modify` or `delete`, and each value has its own schema:

```json
{"order": "CHECKS_FIRST",
 "checks": [
   {"field": "$.request.body.purpose", "check": "ENUM", "values": ["new", "modify", "delete"],
    "message": "purpose must be new, modify or delete", "code": "PURPOSE_INVALID"}],
 "schemaBy": {"field": "$.request.body.purpose",
              "schemas": {"new": "LC_REQ_NEW", "modify": "LC_REQ_MODIFY", "delete": "LC_REQ_DELETE"}}}
```

- **`order`**: `CHECKS_FIRST` (default) runs the checks, then the schema; `SCHEMA_FIRST` the other way round.
- **`checks`** run top to bottom. The **first** that fails stops the request with `400 GW-400-VALIDATION`, which goes to the flow's error handler like any error. Each check has a `field` (`$.request.body.x`, `$.request.headers.x`, `$.request.query.x` or `$.request.path.x`; no `[*]`), a `check`, and optionally a `message` (otherwise a standard one) and a `code`:

| check | takes | passes when |
|---|---|---|
| `REQUIRED` | | the field is there and not `null` |
| `ENUM` | `values: [...]` | the value is one of them (compared as text) |
| `LOOKUP` | `lookup: "CODE"` | the value is a key of that `gw_lookup_entry` table (add a value without touching the flow) |
| `PATTERN` | `pattern: "[0-9]{10}"` | the whole value matches the regular expression |
| `LENGTH` | `min` / `max` | text length (or number of items of an array) is within them |
| `RANGE` | `min` / `max` | the value (a number, or numeric text) is within them |
| `EXPR` | `expr: "${request.body.endDate} >= ${request.body.startDate}"` (no `field`) | the expression is true; it can read only `${request…}`. Values that cannot be compared fail the check (400), not the gateway |

  A missing or `null` field fails every check unless the check has `"optional": true`.
- **`PATTERN` limits** (against patterns that backtrack badly, e.g. `(.*a){12}b`, which could otherwise hold a request thread for minutes): a value longer than `gateway.validation.pattern-max-input` (default 4096 characters, env `GATEWAY_VALIDATION_PATTERN_MAX_INPUT`) fails without being matched ("x is too long to check …"), and a match running longer than `gateway.validation.pattern-timeout` (default `50ms`, env `GATEWAY_VALIDATION_PATTERN_TIMEOUT`) is stopped: the check fails ("x could not be checked against its pattern") and a warning names the pattern, so it can be simplified.
- **`schemaBy`**: the field's value picks the schema. A value it doesn't list uses `request_schema_code`; without one the request fails with `GW-400-VALIDATION` ("purpose must be one of [...]"). `schema_validation` `NONE` / `RESPONSE` turns the schema check off, not the checks.
- **One error only.** Checks stop at the first failure, and a schema reports only its first error.

What the client gets (default error handler):

```json
{"errorCode": "GW-400-VALIDATION", "errorMessage": "Request validation failed", "correlationId": "…",
 "details": ["purpose must be new, modify or delete"], "field": "purpose", "validationCode": "PURPOSE_INVALID"}
```

With `error_handler = RESPOND:<response>` ([§4.11e](#411e-map-the-error-response-error_handler-respond)), the response's rules read `$.error.validation.field`, `.path`, `.check`, `.code` and `.missing` (plus `$.error.details[0]`, the message). `snapErrorHandler` answers `400xx02` (Invalid Mandatory Field) when the field is missing and `400xx01` (Invalid Field Format) otherwise, naming the field. In Studio: Pipeline → **Inbound** → Request validation. The OpenAPI document shows the request body as `oneOf` the picked schemas. Demo: `LC_REQUEST`, `POST /api/v1/lc/requests`.

**Samples.** [`examples/request-validation.sql`](examples/request-validation.sql) adds two flows to any database: `LC_SUBMIT` (this purpose example) and `LC_AMEND` (every kind of check, `SCHEMA_FIRST`, and an error response `RESPOND:invalid` built from `$.error.validation`). The matching requests, with the response each one gets, are under "Request validation" in [`http/gateway.http`](../http/gateway.http).

### 4.2 Rename, nest and flatten fields

| target_path | source_path |
|---|---|
| `$.nama_nasabah` | `$.request.body.customer.name` (nested → flat) |
| `$.data.account.no` | `$.request.body.accountNo` (flat → nested) |
| `$.customer` | `$.request.body.profile` (whole sub-object) |

### 4.3 Copy everything, then adjust

| seq | target_path | source_path / constant | |
|---|---|---|---|
| 1 | `$` | `$.steps.core.body` | copy every field of the core response |
| 2 | `$.status` | `$.steps.core.body.statusCd` + lookup | override one field |
| 3 | `$.source` | constant `CORE` | add a field |

### 4.3a Pass chosen fields through (`COPY`)

Without a rule, a field isn't sent. Instead of writing a rule per field that only moves a value to the same place, mark the fields you want **as they are** with a `COPY` rule (in Studio: tick the field in the Mapping context). Write ordinary rules only for the fields you change.

- `source_path` is a field under `$.steps.<step>.body` or `$.request.body`. `target_path` is where that field already is inside its body, so it **keeps its place and nesting**: `$.steps.account.body.detail.openDate` → `$.detail.openDate`. Whole objects and arrays can be copied too (`$.steps.account.body.detail`).
- The value is copied as it is: no converter, lookup, default, constant, error map or field handler (use a `BODY` rule for that). `required` works as usual.
- Copies are written **before** the other rules, whatever their `seq`. Other rules then add to the copied objects (`$.detail.cabang` lands next to the copied `$.detail.openDate`).
- **A remap overrides the copy.** If another rule of the same list (the same step, response or named response) reads the copied field or a parent of it, the field is not copied. If it reads a field inside a copied object, the object is copied without that field. So ticking a field and also renaming it gives only the new name. This holds whatever that rule writes to (a `HEADER` rule counts too).
- Fields that are neither copied nor mapped are left out, as before.

The core answers `{"acctNo": "1001", "acctName": "BUDI SANTOSO", "detail": {"branch": "JKT01", "openDate": "20200101"}, "internalRef": "X-778"}`:

| seq | target_type | target_path | source_path | |
|---|---|---|---|---|
| 1 | `COPY` | `$.acctName` | `$.steps.account.body.acctName` | passed through |
| 2 | `COPY` | `$.detail.openDate` | `$.steps.account.body.detail.openDate` | passed through |
| 3 | `COPY` | `$.detail.branch` | `$.steps.account.body.detail.branch` | overridden by rule 4: not copied |
| 4 | `BODY` | `$.detail.cabang` | `$.steps.account.body.detail.branch` | renamed |
| 5 | `BODY` | `$.account.number` | `$.steps.account.body.acctNo` | renamed |

The client gets `{"acctName": "BUDI SANTOSO", "detail": {"openDate": "20200101", "cabang": "JKT01"}, "account": {"number": "1001"}}`. `internalRef` isn't sent. (The dev demo `ACCOUNT_DETAIL`, `GET /api/v1/accounts/1001/detail`, is this flow.)

```sql
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path)
SELECT id, 'FLOW_RESPONSE', 1, 'COPY', '$.acctName', '$.steps.account.body.acctName' FROM gw_flow WHERE code = 'ACCOUNT_DETAIL';
```

The Studio preview marks an overridden copy `not copied: mapping rule … maps this field`. To send the **whole** body and change a few fields, use [§4.3](#43-copy-everything-then-adjust) instead.

### 4.3b Remove fields and headers (`REMOVE`)

A `REMOVE` rule deletes something from what the other rules built. It is the counterpart of `COPY`: copy a whole object or list, then drop what the client (or the backend) must not get.

- `target_path` is a **body field** (`$.meta.totalPages`, `$.data[*].bniReferenceNo` for every item of a list, or `$.data[status='NEW'].bniReferenceNo` for some) or a **header name** (`X-Internal`, matched without case). No source, constant, converter or default.
- It runs **after every other rule, whatever its `seq`**, so it removes the field whichever rule wrote it: a `COPY`, a `BODY` rule, or a whole-body copy (`$`).
- Removing something that is not there does nothing.
- On a **step request**, a header `REMOVE` also drops the target system's default header (`gw_target_system_header`), so that backend never gets it. On a **file response** it can drop `Content-Disposition` or `Content-Type`. `X-Correlation-Id` is always sent; a codec's `Content-Type` / `Accept` are added again.
- A transform step and the SNAP `additionalInfo` response take body paths only.

`LC_APPLICATIONS` (dev demo) copies the whole `data` list, then:

| target_type | target_path | phase | |
|---|---|---|---|
| `REMOVE` | `$.data[*].bniReferenceNo` | `FLOW_RESPONSE` | left out of every item |
| `REMOVE` | `$.data[*].actionable` | `FLOW_RESPONSE` | left out of every item |
| `REMOVE` | `X-Channel-Id` | `STEP_REQUEST` (step `lcList`) | the CORE_BANKING default header is not sent |

```sql
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path)
SELECT id, 'FLOW_RESPONSE', 9, 'REMOVE', '$.data[*].bniReferenceNo' FROM gw_flow WHERE code = 'LC_APPLICATIONS';
```

In Studio: **+ Remove rule** under the rules, `REMOVE` in the type list, or open **REMOVE A FIELD OR HEADER** under the live preview and click **remove** next to a field or header.

**Sample.** [`examples/remove-fields.sql`](examples/remove-fields.sql) adds `LC_LIST_SLIM` (`GET /api/v2/lc/applications`): the whole answer of the core copied with `$`, five fields removed (one of them by a REMOVE placed before the copy, to show it still runs last), and the target system's `X-Channel-Id` kept away from the core. The request and the response it gets are under "REMOVE sample" in [`http/gateway.http`](../http/gateway.http).

### 4.4 Move values between headers, path, query and body

| target_type | target_path | source_path | Effect |
|---|---|---|---|
| `BODY` | `$.userId` | `$.request.headers.x-user-id` | header → body |
| `HEADER` | `X-Account` | `$.request.body.account` | body → header |
| `QUERY` | `account` | `$.request.path.accountNo` | path → query |
| `BODY` | `$.lang` | `$.request.query.lang` + default `id` | query → body |
| `HEADER` (`FLOW_RESPONSE`) | `X-Ref` | `$.steps.debit.body.refNo` | downstream body → client response header |

### 4.5 Fixed values and defaults

| target_path | source_path | constant_value | default_value |
|---|---|---|---|
| `$.channel` | | `MOBILE` | |
| `$.version` | | `2` (number) | |
| `$.branch` | | `"001"` (text with quotes; plain `001` would also stay text) | |
| `$.remark` | `$.request.body.note` | | `TRANSFER` |

### 4.6 Format amounts and dates

| target_path | source_path | converter |
|---|---|---|
| `$.amount` | `$.request.body.amount` | `PAD_LEFT:15:0` → `"000000000001000"` |
| `$.trxDate` | `$.request.body.date` | `DATE_FORMAT:yyyy-MM-dd:yyyyMMdd` |
| `$.balance` | `$.steps.core.body.availBal` | `DECIMAL_SCALE:2` → `1500000.00` |
| `$.flag` | `$.steps.core.body.activeFlag` | `TO_BOOLEAN` (`"Y"` → `true`) |

Converters apply **after** the default and lookup, so `default_value` `0` with `PAD_LEFT:15:0` yields `"000000000000000"`.

### 4.7 Translate codes

```sql
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('DEBIT_CREDIT', 'D', 'DEBIT');
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('DEBIT_CREDIT', 'C', 'CREDIT');
```

Then set `lookup_code = 'DEBIT_CREDIT'` on the rule.

### 4.8 Sequential calls: use one call's result in the next

```
step "inquiry"  step_order 1
step "debit"    step_order 2
rule (STEP_REQUEST of debit): $.beneficiaryName ← $.steps.inquiry.body.acctName
```

### 4.9 Run a call only when needed

```sql
UPDATE gw_flow_step SET condition_expr = '${steps.beneficiary.body.statusCd} == ''A'''
WHERE name = 'debit' AND flow_id = (SELECT id FROM gw_flow WHERE code = 'TRANSFER');
```

(In SQL, a `'` inside a string is written `''`.) A skipped step has `outcome = SKIPPED`, which the response can report.

### 4.10 Downstream returns HTTP 200 with an error code in the body

Many core systems answer `200 {"responseCode":"51"}` for a business failure:
1. Set `success_expr` so that only `00` counts as success.
2. Translate the failure codes with a `LookupErrorHandler` ([§5.3](#53-errorhandler-error-responses)). The demo has one called `coreBankingErrorHandler`.

```sql
UPDATE gw_flow_step SET success_expr = '${steps.debit.body.responseCode} == ''00''' WHERE ...;
UPDATE gw_flow SET error_handler = 'coreBankingErrorHandler' WHERE code = 'TRANSFER';

INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('CORE_BANKING_ERRORS', '51',
  '{"status":422,"errorCode":"INSUFFICIENT_FUNDS","errorMessage":"Insufficient balance"}');
```

Result: `422 {"errorCode":"INSUFFICIENT_FUNDS","errorMessage":"Insufficient balance","correlationId":"…"}`. Codes without a lookup row fall back to the standard error (`GW-422-BUSINESS`). The same handler maps non-2xx responses that carry a code, e.g. `404 {"responseCode":"14"}` → `ACCOUNT_NOT_FOUND`.

### 4.11 Best-effort call (notification, logging)

Set `on_failure = 'CONTINUE'`. The flow succeeds even when this call fails, and the response can expose `$.steps.notify.outcome`.

### 4.11a Branch on success or failure

Each step can choose the next step: `next_on_success` and `next_on_failure`. Studio shows them as **If it succeeds** / **If it fails** on the step, and draws the jumps on the pipeline (green above the cards for success, red dashed below for failure).

| Value | `next_on_success` | `next_on_failure` |
|---|---|---|
| empty | the next step_order group (as before) | `on_failure` decides: `STOP` or `CONTINUE` |
| `END` | stop running steps; the response rules build the response | same, the failure is handled |
| `FAIL` | end with the error of the failure that was routed to this branch (or `GW-422-BUSINESS` if none) | not allowed |
| `RESPOND:<name>` | stop running steps and answer with the flow's **named response** `<name>` (its own status and rules) | same, the failure is handled |
| a step name | jump to that step: the steps in between are `SKIPPED` | same, the failure is handled |

Rules, checked on every reload:
- Jumps only go **forward**: the target's `step_order` is higher, so a flow cannot loop.
- A step that branches runs **alone**: no other step may share its `step_order` (otherwise two parallel steps could disagree).
- The target continues with its whole `step_order` group (steps that share its number run too, in parallel).
- Jumped-over steps are `SKIPPED` like a false `condition_expr`; later rules can check `${steps.x.outcome}`.

Example: debit, and on failure run a reversal, then answer with the debit's error (the dev data has it as `TRANSFER_WITH_REVERSAL`, `POST /api/v1/transfers/with-reversal`):

```
debit (1) ──✓──► notify (3) ──► response
   └──✗──► reversal (2) ──✓ FAIL──► 422 with the debit's error
```

```sql
UPDATE gw_flow_step SET next_on_success = 'notify', next_on_failure = 'reversal' WHERE name = 'debit' AND flow_id = …;
UPDATE gw_flow_step SET next_on_success = 'FAIL' WHERE name = 'reversal' AND flow_id = …;
```

A successful debit skips `reversal`; a failed one (send `"amount": 999999999`, the stub answers `51`) skips `notify`. The audit trail shows which steps ran.

#### Named responses: a different client response per branch

Besides its default response (`success_status` + the `FLOW_RESPONSE` rules), a flow can have **named responses** (`gw_flow_response`), each with its own HTTP status and its own `FLOW_RESPONSE` rules (`gw_mapping_rule.response_name = <name>`). A step routes to one with `RESPOND:<name>`; the flow stops there and answers with it. The response handler runs for every response; the response schema only checks the default one.

| `gw_flow_response` column | Required | Meaning |
|---|---|---|
| `flow_id` | ✔ | The flow |
| `name` | ✔ | Unique per flow; a letter, then letters, digits, `_` or `-` |
| `status_code` | ✔ (200) | HTTP status of this response |
| `description` | | Free text |

The dev data's `TRANSFER_WITH_REVERSAL` answers its failure path with one (`109-dev-demo-named-response.xml`):

```
debit ──✓──► notify ──► default response     200 {"refNo": "...", "notified": "SUCCESS"}
  └──✗──► reversal ──✓ RESPOND:reversed ──►  422 {"status": "REVERSED", "reason": "Insufficient funds",
                                                  "reversalRef": "REV-0001", "correlationId": "..."}
```

```sql
INSERT INTO gw_flow_response (flow_id, name, status_code) SELECT id, 'reversed', 422 FROM gw_flow WHERE code = 'TRANSFER_WITH_REVERSAL';
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path, response_name)
SELECT id, 'FLOW_RESPONSE', 1, 'BODY', '$.reason', '$.steps.debit.body.responseMessage', 'reversed' FROM gw_flow WHERE code = 'TRANSFER_WITH_REVERSAL';
UPDATE gw_flow_step SET next_on_success = 'RESPOND:reversed' WHERE name = 'reversal' AND flow_id = …;
```

In Studio: pipeline → under **Client response**, **+ Response** adds one (name, status, description; **Edit response mapping →**), and a step's **If it succeeds / If it fails** offers **Respond · <name>**. The API description lists each named response under its status (a `oneOf` when it shares the default's status), and so does the API specification document ("Other responses").

### 4.11d Pass the backend's HTTP status through (success and failure)

By default the client gets the flow's `success_status` (or a named response's `status_code`), and a failed step gets an error built by the error handler (for an HTTP error from a backend: 502 `GW-502-DOWNSTREAM`). To answer with the **backend's own status**, and to **map a failure's body** like a success:

1. A **`STATUS` rule** on the response sets its HTTP status. It works like any rule: a source (usually `$.steps.<step>.status`), a constant, a `default_value` and a lookup to translate statuses. `target_path` is not used (Studio fills in `status`). It wins over the fixed status. The value must be a whole number from 100 to 599, otherwise 500 `GW-500-MAPPING`.
2. A failed step keeps what the backend answered in the context: `$.steps.<step>.status`, `.headers` and `.body`. This covers a non-2xx status, or a 2xx whose `success_expr` is false. Route the failure to a **named response** with `next_on_failure = RESPOND:<name>` ([§4.11a](#411a-branch-on-success-or-failure)); that response's rules then map the failure, `STATUS` rule included.

Example: an account inquiry whose client sees the backend's status on both paths. The dev data has it as flow `ACCOUNT_PROFILE` (`113-dev-demo-status-passthrough.xml`, `GET /api/v1/accounts/{accountNo}/profile`; try 1001, 2002, 9999, 3003 and 5005 from `http/gateway.http`).

```
inquiry ──✓──► default response   STATUS ← $.steps.inquiry.status          200 / 201 / 206 … as the backend said
                                   $.accountName ← $.steps.inquiry.body.name
   └──✗ RESPOND:failed ──► failed  STATUS ← $.steps.inquiry.status          404 / 409 / 503 … as the backend said
                                   $.errorCode    ← $.steps.inquiry.body.code
                                   $.errorMessage ← $.steps.inquiry.body.message
                                   $.correlationId ← $.correlationId
```

The backend answers `404 {"code": "NF01", "message": "Account not found"}`, and the client gets `404 {"errorCode": "NF01", "errorMessage": "Account not found", "correlationId": "..."}`.

```sql
-- the failure path
UPDATE gw_flow_step SET next_on_failure = 'RESPOND:failed' WHERE name = 'inquiry' AND flow_id = …;
INSERT INTO gw_flow_response (flow_id, name, status_code) VALUES (…, 'failed', 502);   -- 502 only if no STATUS value
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path, response_name) VALUES
  (…, 'FLOW_RESPONSE', 1, 'STATUS', 'status',          '$.steps.inquiry.status',       'failed'),
  (…, 'FLOW_RESPONSE', 2, 'BODY',   '$.errorCode',     '$.steps.inquiry.body.code',    'failed'),
  (…, 'FLOW_RESPONSE', 3, 'BODY',   '$.errorMessage',  '$.steps.inquiry.body.message', 'failed'),
  (…, 'FLOW_RESPONSE', 4, 'BODY',   '$.correlationId', '$.correlationId',              'failed');
-- the success path: the default response (response_name NULL)
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path) VALUES
  (…, 'FLOW_RESPONSE', 1, 'STATUS', 'status',       '$.steps.inquiry.status'),
  (…, 'FLOW_RESPONSE', 2, 'BODY',   '$.accountName', '$.steps.inquiry.body.name');
```

Options:
- **Pass the whole body through:** a `BODY` rule `$ ← $.steps.inquiry.body`.
- **Don't pass every status through**, e.g. never expose the backend's 500: give the `STATUS` rule a lookup, such as `HTTP_STATUS` with `500 → 502` and `503 → 502`. Statuses with no row pass through unchanged, as long as the lookup has no `*` row; add `* → 502` only to replace every unlisted status.
- **Fallback status:** set `default_value` when a step may have no status (a connection error or timeout leaves `$.steps.<step>.status` empty). The response's `status_code` is the last resort.
- **Several steps:** each failing step can route to the same named response, or to its own.

Failures not routed with `RESPOND:` still get the error handler's response (`gw_flow.error_handler`), as before.

In Studio, the quickest way: Pipeline → click the **Client response** card (or a named response) → **Status** → *Pass through · <step>'s HTTP status*. That adds the STATUS rule for you, the fixed status becomes the fallback, and the card shows `HTTP ← <step>`. By hand: Mapping → **Client response** (or a named response) → a rule's type select offers **STATUS**; drop `steps.<step>.status` onto it. The live preview shows the mapped status in its `HTTP/1.1 …` line. Pipeline → the step → **If it fails** → **Respond · failed**.

### 4.11e Map the error response (error_handler RESPOND)

Instead of an `ErrorHandler` bean, a flow's `error_handler` can name one of its own responses: **`RESPOND:<name>`**. Then every failure that no step routes itself is answered by that response and its `FLOW_RESPONSE` rules, like a success. That covers a STOP step failing, a request or response schema check, a mapping error and a handler throwing. The rules can read:

| Path | Example | Meaning |
|---|---|---|
| `$.error.type` | `DOWNSTREAM_HTTP_ERROR` | The error type |
| `$.error.code` | `GW-502-DOWNSTREAM` | The code the standard error response would use |
| `$.error.status` | `502` | The status the standard error response would use, e.g. for a `STATUS` rule |
| `$.error.message` | `Downstream call failed` | The standard message |
| `$.error.reason` | `Downstream returned HTTP 500` | The detailed reason (may be technical) |
| `$.error.step` | `profile` | The failing step, when there is one |
| `$.error.details` | `["$: required property 'amount' not found"]` | Details, e.g. schema violations |

The failed call's `$.steps.<step>.status`, `.headers` and `.body` are there too. The response's status comes from its `STATUS` rule (e.g. `← $.error.status` or `← $.steps.<step>.status`), otherwise from its `status_code`. If the rules themselves fail, the standard error response is sent instead. A response used both by a step's `next_on_failure` and by `error_handler` gets `$.error` only in the second case.

```sql
UPDATE gw_flow SET error_handler = 'RESPOND:failed' WHERE code = 'ACCOUNT_PROFILE';
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path, response_name) VALUES
  (…, 'FLOW_RESPONSE', 1, 'STATUS', 'status',     '$.error.status', 'failed'),
  (…, 'FLOW_RESPONSE', 2, 'BODY',   '$.code',     '$.error.code',   'failed'),
  (…, 'FLOW_RESPONSE', 3, 'BODY',   '$.problems', '$.error.details','failed');
```

The dev data does this for `ACCOUNT_PROFILE` (`114-dev-demo-error-response.xml`). In Studio: Pipeline → **On failure** card → Error handler → **Respond · <response> (map the error)** → **Edit error mapping →**. The Mapping context then lists the `error` fields to drag.

### 4.11b Transform: re-map earlier results for the next steps

A **transform step** calls nothing. Its `STEP_REQUEST` BODY rules build a JSON document from the request and every step with a lower `step_order`, and that document becomes its result: `$.steps.<name>.body`. Later steps, conditions, body templates and the response read it like any other step's result. Use it to reshape or combine data once (rename, nest, convert with converters and lookups, add constants) instead of repeating the same rules in every later step.

| Column | Value |
|---|---|
| `target_system` | `TRANSFORM` (reserved: no target system, storage or SQL datasource may use that code) |
| `http_method`, `path_template`, `body_codec`, `body_template`, `request_handler`, `timeout_ms` | not used (leave empty) |
| `condition_expr`, `success_expr`, `on_failure`, `next_on_success` / `next_on_failure` | as for any step; `success_expr` checks what it built |
| `response_schema_code` | validates what it built → `500 GW-500-MAPPING` |
| `response_handler` | optional Java `MessageHandler` that can change the result after the rules |

Rules: BODY targets only (`$.a.b`, or `$` for the whole result). Or write the result as a JSON **`body_template`** with `${...}` placeholders (as for HTTP steps, [§4.15](#415-xml-or-soap-downstream)): `${request...}`, `${steps...}`, `${correlationId}`, `${x:default}`, and `${body.x}` for what the step's rules built (with converters and lookups). Text goes in quotes (`"${steps.a.body.name}"`), numbers, objects and arrays without (`${body.amount}`); the filled template must be valid JSON (otherwise `500 GW-500-MAPPING`) and becomes the result. Its outcome is `SUCCESS`; the audit trail shows it with method `TRANSFORM`, no URL, and what it built as the response.

The dev data has `ACCOUNT_SUMMARY` (`GET /api/v1/accounts/{accountNo}/summary`, `110-dev-demo-transform.xml`):

```
account (1, CORE_BANKING GET /core/accounts/{acc})
summary (2, TRANSFORM):  $.account.number   ← $.steps.account.body.acctNo
                         $.account.holder   ← $.steps.account.body.acctName
                         $.account.status   ← $.steps.account.body.statusCd   (lookup ACCOUNT_STATUS)
                         $.balance          ← $.steps.account.body.availBal   (DECIMAL_SCALE:2)
                         $.channel          ← $.request.headers.x-channel     (default API)
                         $.source           = CORE_BANKING
notify  (3, POST /notifications):  $.summary ← $.steps.summary.body
response:                          $ ← $.steps.summary.body, $.notified ← $.steps.notify.outcome
```

```sql
INSERT INTO gw_flow_step (flow_id, name, step_order, target_system)
SELECT id, 'summary', 2, 'TRANSFORM' FROM gw_flow WHERE code = 'ACCOUNT_SUMMARY';
```

In Studio: drag **Transform** from the palette onto the pipeline, then **Edit transform mapping →**: the Mapping tab shows "What <name> builds" with a live preview of the result, and later steps see its fields in their CONTEXT.

### 4.11c Condition: check values and route

A **condition step** calls nothing. It checks a list of **cases** in order; the first one whose expression is true sends the flow to its route: a later step, `END`, `FAIL` (422 `GW-422-BUSINESS`) or `RESPOND:<name>` (one of the flow's named responses, e.g. a 400 for invalid input). When no case is true, `next_on_success` is taken, or simply the next step.

| Column | Value |
|---|---|
| `target_system` | `CONDITION` (reserved, like `TRANSFORM`) |
| `cases` | JSON array: `[{"when": "<expression>", "then": "<route>", "label": "<name>"}, ...]`; `when` uses the `condition_expr` syntax ([§3.6](#36-expressions-condition_expr-success_expr)) and may read the request and earlier steps. Combine checks with `&&` / `and`, `\|\|` / `or`, `!` / `not` and parentheses: `${request.body.currency} == 'USD' && (${request.body.amount} > 1000 \|\| ${request.body.vip})`. Studio may add a `builder` object (its rows); the gateway ignores it |
| `next_on_success` | the route when no case is true (empty = next step) |
| `condition_expr` | false = the whole check is skipped |

It has no mapping rules (prepare values with a transform step before it), runs alone in its `step_order`, and routes only forward. Its result `$.steps.<name>.body` is `{"matched": "<label>", "case": <n>, "route": "<route>"}` (`"matched": "otherwise"` when none was true), so a response can say which check failed. The audit trail shows it with method `CONDITION`.

The dev data has `TRANSFER_CHECKED` (`POST /api/v1/transfers/checked`, `111-dev-demo-condition.xml`):

```
check (CONDITION)
  amount missing or <= 0        → RESPOND:invalid          400 {"error": "INVALID_TRANSFER", "reason": "amount must be positive"}
  fromAccount == toAccount      → RESPOND:invalid          400 {"error": "INVALID_TRANSFER", "reason": "same account"}
  amount > 50000000             → RESPOND:needs_approval   202 {"status": "PENDING_APPROVAL", "amount": ...}
  otherwise                     → debit (CORE_BANKING)     200 {"refNo": "...", "status": "POSTED"}
```

```sql
INSERT INTO gw_flow_step (flow_id, name, step_order, target_system, cases)
SELECT id, 'check', 1, 'CONDITION',
       '[{"when": "${request.body.amount} <= 0", "then": "RESPOND:invalid", "label": "amount must be positive"}]'
FROM gw_flow WHERE code = 'TRANSFER_CHECKED';
```

In Studio: drag **Condition** from the palette; the inspector has **Cases** and **Otherwise**. Each case's WHEN is built from rows (field, with suggestions from the request and earlier steps; operator `== != > >= < <=`, *is empty*, *is not empty*, *matches* a regex; value) joined by **ALL (&&)** or **ANY (\|\|)**, and shows the expression it writes; **edit as expression** switches to writing it by hand (parentheses, arithmetic). A field may read a list: `request.body.parties[*].role` or `request.body.parties[role='ADVISING_BANK'].country` ([§3.6](#36-expressions-condition_expr-success_expr)). THEN chooses where to go; ↑ ↓ reorder, **+ Case** adds one. The pipeline draws one purple arrow per case.

### 4.12 Timeouts

```sql
UPDATE gw_flow_step SET timeout_ms = 3000 WHERE name = 'inquiry' AND flow_id = ...;   -- one call
UPDATE gw_flow SET timeout_ms = 8000 WHERE code = 'TRANSFER';                          -- whole flow
```

A step never waits longer than the flow has left.

### 4.13 Downstream systems: add one, change its IP / port

Downstream systems live in `gw_target_system` (reference: [§3.11](#311-gw_target_system--gw_target_system_header)). Changes take effect with `make reload`, without a restart.

**Add a system:**

```sql
INSERT INTO gw_target_system (code, base_url, connect_timeout_ms, read_timeout_ms)
VALUES ('CARD_SYSTEM', 'https://10.20.30.50:8443/cards', 2000, 8000);

INSERT INTO gw_target_system_header (target_code, header_name, header_value)
VALUES ('CARD_SYSTEM', 'X-Api-Key', '${CARD_API_KEY}');   -- the secret stays in an env variable
```

Steps can then use `target_system = 'CARD_SYSTEM'`.

**Change the IP / host / port:**

```sql
UPDATE gw_target_system SET base_url = 'http://10.20.30.41:9080' WHERE code = 'CORE_BANKING';
```

```bash
make reload    # next requests go to 10.20.30.41:9080
```

`base_url` is everything before the step's `path_template`: scheme, host or IP, port and an optional base path. With `http://10.20.30.40:9080/api` and `path_template = /core/accounts/{acc}`, the gateway calls `http://10.20.30.40:9080/api/core/accounts/1001`.

**Same config, different address per environment.** Write a placeholder instead of a literal, e.g. `base_url = '${CORE_BANKING_URL:http://localhost:8089}'`, and set `CORE_BANKING_URL` per environment. The dev demo rows do this, which is why `make run CORE_BANKING_URL=http://10.20.30.40:9080` works locally.

**Alternative: application config.** A system can instead be defined under `gateway.target-systems` in `application.yml` (restart needed):

```yaml
gateway:
  target-systems:
    CARD_SYSTEM:
      base-url: https://cards.internal/api
      connect-timeout-ms: 2000
      read-timeout-ms: 8000
      static-headers:
        X-Api-Key: ${CARD_API_KEY}
```

When a code is in both places, **the database row wins** and the startup/reload log says `overrides application config`. Setting `enabled = false` on the row makes the gateway use the application config again. To see which definition is active, check the log after start or reload:

```
target CORE_BANKING -> http://localhost:8089 (database)
```

HTTP or HTTPS is decided by the scheme of `base_url`. For `https://`, the JVM's trusted CAs are used unless the target sets `tls_mode` ([§4.16](#416-https-downstream-certificates-and-keys)).

### 4.14 Switch things off

```sql
UPDATE gw_flow SET enabled = false WHERE code = 'PAYMENT';           -- endpoint returns 404
UPDATE gw_flow_step SET enabled = false WHERE name = 'notify' AND ...; -- step and its rules ignored
UPDATE gw_flow SET audit_mode = 'OFF' WHERE code = 'HEALTH_PING';    -- no audit rows for this flow
```

On Oracle, booleans are numbers: `enabled = 0` / `1`, `required = 1`.

### 4.15 XML or SOAP downstream

Everything inside the gateway stays JSON: mapping rules, expressions, schemas and handlers. Only the HTTP call to the downstream is converted. Pick the format with `body_codec`:

| `body_codec` | Downstream speaks | Content-Type sent |
|---|---|---|
| *(empty)* / `jsonCodec` | JSON (default) | `application/json` |
| `xmlCodec` | plain XML over HTTP | `application/xml; charset=UTF-8` |
| `soapCodec` | SOAP 1.1 | `text/xml; charset=UTF-8` |
| `soap12Codec` | SOAP 1.2 | `application/soap+xml; charset=UTF-8` |
| your bean, e.g. `partnerSoapCodec` | anything else (SOAP header, WS-Security, signed XML) | yours ([CUSTOM-CLASSES.md §4.6](CUSTOM-CLASSES.md#46-partnersoapcodec-bodycodec-soap-with-a-ws-security-header)) |

Set it on the **target system** (every step calling it) and, only for the odd endpoint that differs, on the **step** (wins):

```sql
UPDATE gw_target_system SET body_codec = 'soapCodec' WHERE code = 'LEGACY_CORE';   -- all calls are SOAP
UPDATE gw_flow_step SET body_codec = 'jsonCodec' WHERE name = 'health' AND ...;      -- except this one
```

**How JSON and XML correspond.** `BODY` rules build JSON; the codec turns it into XML:

| JSON built by rules | XML sent |
|---|---|
| `{"Inquiry":{"accountNo":"123"}}` | `<Inquiry><accountNo>123</accountNo></Inquiry>` |
| `{"L":{"item":[{"id":1},{"id":2}]}}` | `<L><item><id>1</id></item><item><id>2</id></item></L>` (array = repeated element) |
| `{"amt":{"@currency":"IDR","#text":"10"}}` | `<amt currency="IDR">10</amt>` (`@` = attribute, `#text` = text) |
| `{"ns:Req":{"@xmlns:ns":"urn:bank"}}` | `<ns:Req xmlns:ns="urn:bank"/>` (prefixes and namespaces) |
| `{"a":null}` | `<a/>` |

Use the `['...']` path syntax for names with `:` or `@`: `target_path = $['ns:Req']['ns:accountNo']`.

For `xmlCodec` the body must have **exactly one** top-level field (the root element). For `soapCodec` each top-level field becomes an element inside `<soapenv:Body>`; the envelope is added for you.

**Reading the response.** The XML is decoded to JSON before anything else sees it:

- Element names lose their namespace prefix: `<ns2:InquiryResponse>` → `InquiryResponse`.
- Every value is **text** (XML has no numbers): `<balance>100.10</balance>` → `"100.10"`. Compare it as text in `success_expr`, or convert it with a `converter`.
- A repeated element becomes an array, a single one stays an object. If a list can have one item, read it with a path that works for both, or normalise it in a `response_handler`.
- Attributes become `@name`, text next to attributes or children becomes `#text`, and `xsi:nil="true"` becomes `null`.
- `xmlCodec`: `$.steps.<name>.body.<RootElement>...`. `soapCodec`: the children of `<Body>`, so also `$.steps.<name>.body.<ResponseElement>...`. The SOAP Header is ignored.
- A SOAP fault normally comes with HTTP 500 → `DOWNSTREAM_HTTP_ERROR`, and the decoded fault is in the step body for error handlers: `$.steps.<name>.body.Fault.faultstring` (SOAP 1.1) or `.Fault.Reason.Text` (SOAP 1.2). If your service answers faults with HTTP 200, add `success_expr = ${steps.<name>.body.Fault} == null`.
- DOCTYPE declarations are rejected (no XXE).

**Complete SOAP example** (statements in the same style as the tutorial):

```sql
INSERT INTO gw_target_system (code, base_url, body_codec)
VALUES ('LEGACY_CORE', '${LEGACY_CORE_URL:http://localhost:8089}', 'soapCodec');

-- flow POST /api/v1/legacy/inquiry with one step 'inquiry' -> LEGACY_CORE POST /ws/AccountService
-- STEP_REQUEST rules of step 'inquiry':
--   HEADER  SOAPAction                               constant  "urn:bank/Inquiry"
--   BODY    $['ns:InquiryRequest']['@xmlns:ns']      constant  "urn:bank"
--   BODY    $['ns:InquiryRequest']['ns:accountNo']   source    $.request.body.accountNo
-- FLOW_RESPONSE rules:
--   BODY    $.name     source  $.steps.inquiry.body.InquiryResponse.name
--   BODY    $.balance  source  $.steps.inquiry.body.InquiryResponse.balance
```

The gateway sends:

```xml
POST /ws/AccountService
Content-Type: text/xml; charset=UTF-8
SOAPAction: urn:bank/Inquiry

<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><ns:InquiryRequest xmlns:ns="urn:bank"><ns:accountNo>123</ns:accountNo></ns:InquiryRequest></soapenv:Body></soapenv:Envelope>
```

and turns `<S:Body><ns2:InquiryResponse><ns2:name>BUDI</ns2:name><ns2:balance>100.10</ns2:balance>…` into `{"name":"BUDI","balance":"100.10"}` for the client. For SOAP 1.2 (`soap12Codec`) the `SOAPAction` header is moved into the Content-Type `action` parameter automatically. The integration test `soapTargetSystemIsCalledInXmlAndAnsweredInJson` runs exactly this flow.

**Audit and masking.** For an XML or SOAP step the audit stores the request and response exactly as they were on the wire, the XML text, so the audit trail shows what the downstream really received and sent back (Studio indents a one-line reply). `gateway.masking.fields` still applies: in XML text an element or attribute whose local name is listed (`<q0:pin>`, `pin="..."`) has its value replaced. Response rules still read the decoded JSON (`$.steps.<name>.body...`).

#### Body template: paste the exact XML (SOAP envelopes with their namespaces)

When a downstream needs an exact document (namespaces and prefixes such as `q0:` / `bo:`, `xsi:type`, attributes), write it out instead of building it from rules: set the step's `body_template` (Studio: select the step → **Body template**) and use `${...}` placeholders for the values:

```xml
<soapenv:Envelope
	xmlns:q0="http://service.example.com/core"
	xmlns:bo="http://service.example.com/core/bo"
	xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
	xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
    <soapenv:Body>
        <q0:transaction>
            <request>
                <systemId>API</systemId>
                <content xsi:type="bo:AccountShortInquiryReq">
                    <accountNum>${request.path.accountNo}</accountNum>
                    <options>${request.body.option:8}</options>
                    <amount>${body.amount}</amount>
                </content>
            </request>
        </q0:transaction>
    </soapenv:Body>
</soapenv:Envelope>
```

| Placeholder | Value |
|---|---|
| `${request.path.x}`, `${request.query.x}`, `${request.headers.x}`, `${request.body.a.b}` | from the client's request |
| `${steps.<step>.body.x}` | from an earlier step's result |
| `${correlationId}` | the request's correlation ID |
| `${body.x}` | from this step's own BODY rules, so converters, lookups, defaults and field handlers still apply (e.g. BODY `$.amount` ← `$.request.body.amount` with `DECIMAL_SCALE:2`) |
| `${path:default}` | the default when the value is missing or null (else empty) |

The template is sent exactly as written, with every placeholder filled. Values are escaped for the format: in XML `& < > " '` become entities, so client data can never break the document; in a JSON template (starts with `{` or `[`) values are escaped as inside a JSON string, so write `"${request.body.note}"` for text and `${request.body.amount}` for a number. A placeholder that is not closed, does not start with `request`, `steps`, `correlationId` or `body`, or reads a step that has not run yet is reported on reload. `[*]` is not allowed in a placeholder; use an index (`[0]`).

With a template the BODY rules no longer build the body (they only feed `${body.x}`); HEADER, QUERY and PATH rules apply as usual (e.g. a `SOAPAction` header). The **response** is still decoded by `body_codec` into JSON for the response mapping; an XML template without a `body_codec` defaults to `soapCodec` when it contains an `Envelope`, otherwise `xmlCodec`. The request goes out as `text/xml; charset=UTF-8` (SOAP 1.2: `application/soap+xml`), JSON as `application/json`, anything else as `text/plain`, unless a HEADER rule sets `Content-Type`. The audit trail shows the exact text that was sent and the raw reply; Studio's live preview (Mapping tab) shows it filled from the sample context.

**Examples** (dev profile, `105-dev-demo-body-templates.xml`, stubbed in WireMock; requests in `http/gateway.http`):

| Flow | Shows |
|---|---|
| `GET /api/v1/soap/accounts/{accountNo}?option=8` (`SOAP_ACCOUNT_INQUIRY`) | the envelope above with `${request.path.accountNo}` and `${request.query.option:8}`, a `SOAPAction` HEADER rule, the SOAP response mapped back (`DECIMAL_SCALE:2`, lookup `ACCOUNT_STATUS`), `success_expr` on the `responseCode` (unknown account → 422) |
| `POST /api/v1/soap/transfers` (`SOAP_TRANSFER`) | a JSON request turned into a SOAP envelope with a SOAP Header; `${body.amount}` through `DECIMAL_SCALE:2`, `${correlationId}`, `${request.headers.x-channel:MOBILE}`, a remark with `&` and `<` escaped. The WireMock stub accepts any transfer between two different accounts (`responseCode` 00); the same account on both sides is rejected (51, the flow answers 422) |
| `POST /api/v1/template/notify` (`TEMPLATE_NOTIFY`) | a JSON template: nested objects, a number `${request.body.amount:0}`, an array `${request.body.recipients:[]}` inserted as JSON |

```bash
curl -s 'localhost:8080/api/v1/soap/accounts/1001?option=8'
{"accountNo":"1001","name":"BUDI SANTOSO","currency":"IDR","balance":1500000.50,"status":"ACTIVE"}
```

### 4.16 HTTPS downstream: certificates and keys

Whether a downstream is called over HTTP or HTTPS is the scheme of its `base_url` (`http://` or `https://`). For HTTPS, each target system chooses how the connection is secured with `tls_mode`:

| `tls_mode` | What happens | Use for |
|---|---|---|
| `VERIFY` (default, NULL) | The server certificate must chain to a CA the JVM trusts, and match the host name | Public or company-CA certificates the JVM already trusts |
| `INSECURE` | Any certificate and host name is accepted; a warning is logged on every reload | Dev/test systems with self-signed certificates only. Never production: anyone in the network path can read and change the traffic. Set `gateway.tls.allow-insecure: false` (env `GATEWAY_TLS_ALLOW_INSECURE=false`) in production and a target system with `INSECURE` becomes a configuration error: startup fails and a Studio save is refused |
| `CUSTOM` | `tls_trust_store` replaces the JVM CAs for this target, and/or `tls_key_store` presents a client certificate (mutual TLS) | An internal CA or a pinned self-signed certificate; partners that require a client certificate |

A store is either **PEM text** (`-----BEGIN CERTIFICATE-----...`), or a **path** on the gateway server to a `.pem`/`.crt` file (PEM), a `.p12`/`.pfx` file (PKCS12) or a `.jks` file. `classpath:` and `file:` prefixes work. A PEM key store contains the client certificate chain and the private key (one file). Passwords are needed for PKCS12/JKS stores and encrypted PEM keys.

Keep key material out of the database: put files on the server (or a mounted secret) and store only the path, or use `${ENV_VAR}` placeholders for paths, PEM text and passwords. Files are read on every load and reload, so a renewed certificate is picked up by `make reload` (or **Save & reload** in Studio) without a restart. A wrong path, an unreadable store or a wrong password is a config error, so the reload is rejected and the old configuration keeps running.

```sql
-- internal CA: trust only that CA for CORE_BANKING
UPDATE gw_target_system SET base_url = 'https://core.internal:9443', tls_mode = 'CUSTOM',
       tls_trust_store = '/etc/gateway/tls/company-ca.pem'
 WHERE code = 'CORE_BANKING';

-- partner that requires mutual TLS: our client certificate from a PKCS12 file, password from the environment
UPDATE gw_target_system SET base_url = 'https://api.partner.co.id', tls_mode = 'CUSTOM',
       tls_key_store = '/etc/gateway/tls/gateway-client.p12', tls_key_store_password = '${PARTNER_P12_PASSWORD}'
 WHERE code = 'PARTNER';

-- dev only: a test server with a self-signed certificate
UPDATE gw_target_system SET tls_mode = 'INSECURE' WHERE code = 'CARD_SYSTEM';
```

The same settings exist for targets in `application.yml`:

```yaml
gateway:
  target-systems:
    PARTNER:
      base-url: https://api.partner.co.id
      tls:
        mode: CUSTOM
        trust-store: /etc/gateway/tls/partner-ca.pem
        key-store: /etc/gateway/tls/gateway-client.p12
        key-store-password: ${PARTNER_P12_PASSWORD}
```

In Gateway Studio: **Target systems**, then the target's **TLS** section. The badge shows HTTP or HTTPS from the resolved base URL; pick the mode and, for `CUSTOM`, fill in the trust store and/or key store.

### 4.17 Query a database

A **database query step** runs one SQL statement instead of an HTTP call. Its request mapping supplies the SQL parameters from the client's path, query string, headers or body; the rows come back as JSON in `$.steps.<step>.body`, and the response mapping shapes them for the client like any other step result.

**1. The datasource** (`application.yml`). `GATEWAY_DB` (the gateway's own database) is there by default, read-only:

```yaml
gateway:
  sql:
    max-rows: 1000                       # more rows are cut off, truncated: true
    datasources:
      GATEWAY_DB:
        url: ${GATEWAY_SQL_DB_URL:}      # empty = the gateway's own database
        read-only: ${GATEWAY_SQL_DB_READ_ONLY:true}
      REPORTING:                         # any other database: its own small connection pool
        url: jdbc:postgresql://reporting-db:5432/reports
        username: ${REPORTING_DB_USER}
        password: ${REPORTING_DB_PASSWORD}
        max-pool-size: 5
        read-only: true
```

`read-only: true` allows only `SELECT` / `WITH` (checked at reload) and runs each query in a read-only transaction, so the database itself refuses writes. Set it to `false` for `INSERT` / `UPDATE` / `DELETE`. The JDBC driver must be on the classpath (PostgreSQL and Oracle are).

**2. The step**: `target_system` = the datasource, `sql_text` = the statement, no `http_method` / `path_template`.

```sql
INSERT INTO gw_flow_step (flow_id, name, step_order, target_system, sql_text, success_expr)
SELECT id, 'user', 1, 'GATEWAY_DB',
       'SELECT id, username, full_name AS "fullName", email, phone, status, created_at AS "createdAt"
        FROM tbl_ms_user
        WHERE id = :id',
       '${steps.user.body.rowCount} > 0'
FROM gw_flow WHERE code = 'SQL_USER_DETAIL';
```

**3. The parameters**: one `BODY` rule per `:name`, writing `$.name`. The value is **bound** (`?`), never pasted into the SQL, so request data cannot change the statement:

| target_path | source_path | converter | default |
|---|---|---|---|
| `$.id` | `$.request.path.id` | `TO_NUMBER` | |
| `$.q` | `$.request.query.q` | | |
| `$.status` | `$.request.query.status` | `UPPER` | |
| `$.limit` | `$.request.query.limit` | `TO_NUMBER` | `10` |

Path and query values are text: add `TO_NUMBER` when the column is a number (PostgreSQL refuses to compare text with a number). A missing value is bound as `NULL`, so optional filters read `COALESCE(:status, status)`. An array binds each element, for `IN (:ids)`. Every `:name` must have a rule; the reload says which one is missing.

**4. The result** is the step's body:

```json
{"rows": [{"id": 1, "username": "budi.santoso", "fullName": "Budi Santoso", ...}], "rowCount": 1, "truncated": false}
```

and `{"updated": 1}` for `INSERT` / `UPDATE` / `DELETE`. Numbers stay numbers, dates and times become ISO-8601 text (`2026-10-09T14:14:15.305862`), PostgreSQL `json`/`jsonb` columns become JSON. Unquoted column names come back in lower case on both PostgreSQL and Oracle; use a quoted alias (`AS "fullName"`) for any other spelling.

**5. Map it for the client** with `FLOW_RESPONSE` rules, as for any step: `$.user ← $.steps.user.body.rows[0]` for one row, `$.items[*].name ← $.steps.users.body.rows[*].fullName` for a list, `$.count ← $.steps.users.body.rowCount`, plus converters and lookups.

The demo flows (`103-dev-demo-sql-flows.xml`, dev profile) do exactly this:

```bash
curl -s localhost:8080/api/v1/sql/users/1
{"user":{"id":1,"username":"budi.santoso","fullName":"Budi Santoso","email":"budi.santoso@example.com","phone":"081200000001","status":"ACTIVE","createdAt":"2026-10-09T14:14:15.305862"}}

curl -s 'localhost:8080/api/v1/sql/users?status=active&limit=5'
{"items":[{"id":1,"username":"budi.santoso","name":"Budi Santoso","active":true},{"id":2,"username":"siti.aminah","name":"Siti Aminah","active":true}],"count":2}

curl -s localhost:8080/api/v1/sql/users/999      # no row: success_expr is false
{"errorCode":"GW-422-BUSINESS","errorMessage":"Downstream reported a business error","correlationId":"…","step":"user"}

curl -s localhost:8080/api/v1/sql/users/abc      # TO_NUMBER on the path value fails: the client's fault
{"errorCode":"GW-400-MAPPING","errorMessage":"Message mapping failed","correlationId":"…","step":"user","details":["mapping rule 28 ($.request.path.id -> $.id): Not a number: 'abc'"]}
```

When the database fails:

| What happened | Error |
|---|---|
| Query timeout (`timeout_ms`, else `gateway.default-step-timeout-ms`) | `504 GW-504-DOWNSTREAM` (or `GW-504-FLOW` when the flow's time ran out first) |
| Database unreachable | `502 GW-502-CONNECTION` |
| Anything else: constraint, syntax, permission, … | `502 GW-502-DATABASE` |

The client gets only the standard message; the database's own error (SQL state, vendor code, message) is in the log and in the audit trail's step response, so table and column names never reach the client. Condition, success expression, response schema, request/response handlers, `on_failure`, parallel groups and the audit trail work as for HTTP steps (the audit row shows method `SQL` and `DATASOURCE: SELECT …` as the URL; the parameters are the request payload, the result the response payload).

In Gateway Studio: drag **Query GATEWAY_DB** (palette, *Database query*) onto the pipeline. The inspector has the datasource, an SQL editor with syntax highlighting, and the list of `:parameters` with the rule that sets each one; **+ Add rule for :x** creates the missing rules (source guessed from a path variable of the same name, else the query string or body; `TO_NUMBER` for id-like names). The Mapping tab's *Parameters of …* shows the bound values live, and the context tree offers the selected columns (`$.steps.<step>.body.rows[*].<column>`) for the response mapping.

### 4.18 File uploads, local storage and S3

**What the gateway accepts.** Besides JSON, a flow can receive:

| Request `Content-Type` | `$.request.body` | `$.request.files` |
|---|---|---|
| `application/json` (or none) | the JSON | |
| `multipart/form-data` | the text fields | one entry per file field: `$.request.files.<field>` |
| `application/x-www-form-urlencoded` | the form fields (not the query string's) | |
| a binary type: `application/pdf`, `image/*`, `audio/*`, `video/*`, `application/octet-stream`, `application/zip`, `text/csv`, Word / Excel | `{}` | the whole body as `$.request.files.body`; its name from `Content-Disposition: …; filename=…` or `X-File-Name` |

A file entry describes the upload; the content itself stays in the gateway (custom Java code reads it with `ctx.file("<field>")`):

```json
{"field": "file", "filename": "Q3 report.pdf", "contentType": "application/pdf", "size": 24680, "sha256": "3a0104d0…"}
```

so rules can read `$.request.files.file.filename`, `.size` and so on. Limits: `gateway.files.max-size` (default 20MB, env `GATEWAY_FILES_MAX_SIZE`) per file or raw body and `gateway.files.max-request-size` (25MB) per multipart request; more → `413 GW-413-FILE` before any flow runs. Request schemas validate `$.request.body` (the text fields).

**Storages** are configured like target systems: in the database (`gw_storage`, Gateway Studio → **Storages**), and optionally in `application.yml` (`gateway.storages`). An enabled database row wins over an `application.yml` storage of the same code; a disabled row hides it. Database storages apply on **Save & reload** (or `POST /admin/config/reload`), with no restart.

`gw_storage`:

| Column | Meaning |
|---|---|
| `code` | What a step's `target_system` names, e.g. `S3_FILES` |
| `storage_type` | `LOCAL` or `S3` |
| `base_dir` | LOCAL: a directory on the gateway host (created by the first upload) |
| `bucket`, `key_prefix`, `region` | S3 |
| `endpoint`, `path_style` | S3-compatible servers (MinIO, …): their URL and `true`; empty = AWS |
| `access_key`, `secret_key` | S3 credentials; empty = the default AWS chain (environment, profile, instance role) |
| `allowed_types` | Comma-separated, `image/*` style; empty = any. Otherwise `415 GW-415-FILE` |
| `max_size` | `10MB`, `512KB`, …; empty = only the upload limit. Otherwise `413 GW-413-FILE` |
| `enabled` | `false` = not available (and hides an `application.yml` storage of the same code) |

Every text value may be a `${ENV_VAR}` / `${ENV_VAR:default}` placeholder, resolved by the gateway on every reload, so buckets and keys stay in the environment, not in the table (an unresolvable placeholder in an enabled storage is a validation error and the reload is refused). The dev data has `S3_FILES`, disabled, pointing at `${S3_BUCKET}`, `${S3_ACCESS_KEY:}` and so on.

```sql
INSERT INTO gw_storage (code, storage_type, bucket, key_prefix, region, access_key, secret_key, allowed_types, max_size)
VALUES ('S3_FILES', 'S3', '${S3_BUCKET}', 'uploads/', 'ap-southeast-1', '${S3_ACCESS_KEY}', '${S3_SECRET_KEY}',
        'image/*,application/pdf', '10MB');
```

The same in `application.yml` (`LOCAL_FILES`, `./data/files`, is there by default):

```yaml
gateway:
  storages:
    LOCAL_FILES:
      type: local
      base-dir: ${GATEWAY_FILES_DIR:./data/files}
      allowed-types: image/*,application/pdf,text/csv,text/plain,application/octet-stream
      max-size: 10MB
    S3_ARCHIVE:
      type: s3
      bucket: ${S3_BUCKET}
      prefix: uploads/
      region: ap-southeast-1
      endpoint: ${S3_ENDPOINT:}
      path-style: false
      access-key: ${S3_ACCESS_KEY:}
      secret-key: ${S3_SECRET_KEY:}
```

**The step.** A step whose `target_system` is a storage is a **file storage step**:

```sql
INSERT INTO gw_flow_step (flow_id, name, step_order, target_system, http_method, path_template)
SELECT id, 'store', 1, 'LOCAL_FILES', 'PUT', '/{yyyy}/{MM}/{uuid}-{filename}'
FROM gw_flow WHERE code = 'FILE_UPLOAD';
-- which file: BODY $.file <- the upload
INSERT INTO gw_mapping_rule (flow_id, step_id, phase, seq, target_type, target_path, source_path, required)
SELECT f.id, s.id, 'STEP_REQUEST', 1, 'BODY', '$.file', '$.request.files.file', true
FROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id WHERE f.code = 'FILE_UPLOAD' AND s.name = 'store';
```

- `http_method`: `PUT` stores, `DELETE` deletes the object at the key.
- `path_template` is the **object key**. Its `{variables}` are PATH rules of the step or built in: `{uuid}` `{correlationId}` `{filename}` `{name}` (without extension) `{ext}` `{field}` `{yyyy}` `{MM}` `{dd}` `{HH}` `{mm}` `{ss}`; a rule wins over a built-in. Every value is made safe for a key (letters, digits, `. _ -`; anything else becomes `_`; never `..` or `/`), so a client's file name `../../etc/passwd` is stored as `…-passwd` inside the storage. Local keys are resolved under `base-dir` and checked to stay there; S3 keys get the storage's `prefix`.
- BODY `$.file` ← `$.request.files.<field>` is required for `PUT`; an optional BODY `$.contentType` overrides the upload's content type.
- A missing upload is the client's fault: with `required` on the rule → `400 GW-400-MAPPING`.

The step's result (`$.steps.<step>.body`), for the response mapping:

```json
{"storage": "LOCAL_FILES", "key": "2026/10/a5ac2518-…-demo.pdf", "location": "file:///…/data/files/2026/10/a5ac2518-…-demo.pdf",
 "filename": "demo.pdf", "contentType": "application/pdf", "size": 13, "sha256": "3a0104d0…", "etag": "…(S3 only)"}
```

and `{"storage", "key", "deleted"}` for `DELETE`. S3 objects get the content type and user metadata `filename` and `sha256`. Writing fails → `502 GW-502-STORAGE` (details in the log and audit trail only); a timeout → `504`. The audit trail shows the step with method `PUT`/`DELETE`, the location as its URL, the file's description as the request (never the content).

**The demo flows** (`104-dev-demo-file-flows.xml`, dev profile):

```bash
curl -s -F "file=@invoice.pdf;type=application/pdf" -F "description=Invoice October" localhost:8080/api/v1/files
{"fileId":"2026/10/a5ac2518-6212-4783-9a94-a8f917b30e4c-demo.pdf","filename":"demo.pdf","contentType":"application/pdf","size":13,"sha256":"3a0104d0…","description":"Invoice October"}

curl -s -H "Content-Type: image/png" -H "X-File-Name: logo.png" --data-binary @logo.png localhost:8080/api/v1/documents
{"fileId":"documents/5a2f3e9c-4d29-4c7d-90d8-753f95a4f2fd-logo.png","filename":"logo.png","contentType":"image/png","size":13}

curl -s -X DELETE localhost:8080/api/v1/files/2026/10/a5ac2518-6212-4783-9a94-a8f917b30e4c-demo.pdf
{"fileId":"2026/10/a5ac2518-6212-4783-9a94-a8f917b30e4c-demo.pdf","deleted":true}
```

**To S3 instead**: in Studio → **Storages**, fill in `S3_FILES` (bucket, region, keys, or keep the `${S3_…}` placeholders and set those environment variables), **Test connection** (it checks the bucket with these settings, unsaved ones too, and writes nothing), switch it on, then select it as the step's storage and **Save & reload**. For MinIO and other S3-compatible servers set the endpoint (e.g. `http://localhost:9000`) and path-style addressing. The API docs (`/docs`) describe upload flows as `multipart/form-data` (or a binary body), so Swagger UI's *Try it out* can send files.

In Gateway Studio, **Storages** lists the database storages (add with **+ Local storage** / **+ S3 storage**; a literal key gets a "stored as plain text" warning) and, read-only, those of `application.yml` (**Override in database** copies one into the table). Drag **Store file · LOCAL_FILES** (palette, *File storage*, which lists both kinds) onto the pipeline. The inspector has the storage (with its location, allowed types and limit), the operation, the form field of the upload, the object key, and the key's variables with **+ Add rule for {x}** for the ones that are neither built in nor set. The live preview shows the key, location and file the step would use. The flow's **Tests** tab sends JSON only, so generated cases for upload flows have no file; test them with curl, `http/gateway.http` or Swagger UI.

---

#### Form data in, JSON out

A multipart request's text fields are a JSON object in `$.request.body`, so a step's BODY rules or JSON body template send them on as JSON like any other field. Two more things make a whole upload forwardable as one JSON document:

- **JSON parts become JSON.** A part sent with `Content-Type: application/json` (or any `+json` type) is parsed, so its nested fields can be mapped: `-F 'metadata={"customer":{"id":"1001"}};type=application/json'` → `$.request.body.metadata.customer.id`. Invalid JSON stays text. Parts without that type are always text.
- **The file's content.** `$.request.files.<field>.base64` (the content Base64-encoded) and `$.request.files.<field>.text` (the content as UTF-8 text, for CSV / XML / JSON files) can be read by rules, body templates and conditions. They are built only when read, and are not part of the request in the audit trail (which keeps `filename`, `contentType`, `size`, `sha256`). The step that sends them records them in its own audit payload, so mind the size.

The dev data has `DOCUMENT_FORWARD` (`POST /api/v1/documents/forward`, `112-dev-demo-document-forward.xml`): one step posts this JSON body template to the core system.

```json
{
  "document": {
    "name": "${request.files.file.filename}",
    "contentType": "${request.files.file.contentType}",
    "size": ${request.files.file.size},
    "content": "${request.files.file.base64}"
  },
  "customerId": "${request.body.metadata.customer.id}",
  "tags": ${request.body.metadata.tags:[]},
  "description": "${request.body.description:}"
}
```

```bash
curl -X POST localhost:8080/api/v1/documents/forward \
     -F "file=@contract.pdf" \
     -F 'metadata={"customer":{"id":"1001"},"tags":["contract"]};type=application/json' \
     -F "description=Signed contract"
# 201 {"documentId":"DOC-0001",...}   (DOC-0001 for the stub's test file note.txt, DOC-0002 otherwise)
```

The same works with BODY rules instead of a template (`$.document.content ← $.request.files.file.base64`), and together with a storage step that keeps a copy.

### 4.19 SNAP responses (Bank Indonesia)

A flow answers in the SNAP format with two bean names and some rows:

```json
{"responseCode": "4032414", "responseMessage": "Insufficient Funds", "additionalInfo": {"referenceNo": "..."}}
```

`responseCode` is the HTTP status (3 digits), the flow's **service code** (the first 2 characters of `gw_flow.service_code`) and the case code (2), so `403` + `24` + `14`.

| Set | To |
|---|---|
| `gw_flow.response_handler` | `snapResponseHandler`: a success gets `responseCode` (`<status><service code>00`, e.g. `2002400`) and `responseMessage` (e.g. `Successful`) first, the body your rules built after, `additionalInfo` last |
| `gw_flow.error_handler` | `snapErrorHandler`: failures become SNAP error responses (below) |
| `gw_flow.service_code` | e.g. `24`, unique within the application ([§3.1](#31-gw_flow)) |

**The codes are rows** in `gw_lookup_entry`, all editable in Studio → Lookups:

| Lookup | Rows |
|---|---|
| `SNAP_RESPONSE_CODE` | The SNAP catalog: `source_value` `403.14` (status, dot, case), `target_value` the message (`Insufficient Funds`) or `{"message": "..."}`. Messages may hold `{field name}` and `[reason]`, filled per error. The codes the gateway itself uses are built in, so a missing row never breaks a response. |
| `SNAP_ERR_<target system>` | A downstream's own codes to SNAP codes, e.g. `SNAP_ERR_CORE_BANKING`: `51` → `403.14`, `14` → `404.11`, `HTTP_404` → `404.01`, `*` → `500.02`. The row `@codePath` lists where the code is in the failed call (default `["$.body.errorCode", "$.body.code", "$.body.responseCode"]`); numbers and text match the same row. Keys are tried in order: `<status>:<code>`, `<code>`, `HTTP_<status>`, `*`. The row `@errorMap` adds fields from an error map to `additionalInfo` (below). |
| `SNAP_GATEWAY_ERROR` | The gateway's own failures by error type (`REQUEST_SCHEMA_INVALID`, `DOWNSTREAM_TIMEOUT`, …), with built-in defaults |

A row's value is a SNAP code (`"403.14"`) or an object: `{"snap": "403.14", "message": "...", "reason": "...", "messagePath": "$.body.message", "httpStatus": 200}`. `message` replaces the catalog text, `reason` fills `[reason]`, `messagePath` copies the text from the failed call (`{status, headers, body}`; the downstream's own message is only ever copied this way), and `httpStatus` sends another HTTP status than the SNAP code's (`responseCode` keeps the SNAP one).

**`additionalInfo`** is optional: add a named response called `additionalInfo` (Studio: **+ Response**) and give it BODY rules. It is sent, on success and on error, only when its rules produce at least one field; on an error they can read `$.error.*` and the failed call at `$.steps.<step>.*`.

**An error map for every flow of a backend.** The row `@errorMap` of `SNAP_ERR_<target system>` adds fields from an error map ([§3.5a](#35a-gw_error_map)) to `additionalInfo` of that backend's errors (HTTP and business errors), in every flow that calls it, without rules in the flows. Its value:

```json
{"map": "BG_OUTWARD_ERRORS",
 "fields": {"errorMessage": "messageEn", "messageKey": "messageKey"},
 "fill": true, "index": 0,
 "where": [{"field": "httpStatus", "source": "$.status"},
           {"field": "errorCode",  "source": "$.body.errorCode", "match": "template"},
           {"field": "message",    "source": "$.body.message",   "match": "template"}]}
```

`where` works as `error_map_where`, but reads the failed call (`$.status`, `$.headers`, `$.body`), so it doesn't depend on the step's name. `fields` names what goes into `additionalInfo` (`errorMessage`) and which field of the matched entry it takes (`messageEn`); all of them come from the same entry, and a field the entry doesn't have is left out. `fill` and `index` work as `error_map_fill` / `error_map_index`. No match: nothing is added. A flow's own `additionalInfo` rules still apply, and their keys win. Each lookup is logged like a rule's (`error map BG_OUTWARD_ERRORS for SNAP_ERR_<target>: where …`), and mistakes in the row are reported on reload.

```sql
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('SNAP_ERR_BNI_SERVICE_BG_OUTWARD', '@errorMap',
  '{"map":"BG_OUTWARD_ERRORS","fields":{"errorMessage":"messageEn"},"fill":true,"where":[{"field":"httpStatus","source":"$.status"},{"field":"errorCode","source":"$.body.errorCode","match":"template"},{"field":"message","source":"$.body.message","match":"template"}]}');
```

A status that cannot carry a body (204, 205, 304, 1xx) is sent as `gateway.snap.no-body-status` (200), with `responseCode` still telling the original (`204G000`).

Example (dev profile): `SNAP_TRANSFER`, `POST /api/v1/snap/transfers`, service code `24`. An unknown source account gives `404 4042411 Invalid Card/Account/Customer`, too large an amount `403 4032414 Insufficient Funds`, a success `200 {"responseCode":"2002400","responseMessage":"Successful", ...}`.

### 4.20 Friendly error messages from an error list

Backends answer errors with their own codes and messages, often in another language. With an **error map** ([§3.5a](#35a-gw_error_map)) you keep the list of every backend error, with the message the client should see, as one JSON array, and a mapping rule picks the right message.

1. **Prepare the list**, e.g. from a spreadsheet: one object per error, with the fields you match on and the fields you want to send.
   ```json
   [{"service": "direct-trade", "httpStatus": 409, "errorCode": "INVALID_STATE",
     "message": "Aplikasi {applicationNo} tidak dalam status DRAFT.",
     "messageEn": "Application {applicationNo} is not in DRAFT status.",
     "generalMessage": "The application is not in the right status for this action. Reload the page."}]
   ```
2. **Studio → Error maps → + New error map**, paste it. The screen shows the number of entries and the fields it found.
3. **In the flow, Mapping → the error response** (the named response the `error_handler` `RESPOND:<name>` answers with, [§4.11e](#411e-map-the-error-response-error_handler-respond)): **+ Error map rule**, target `$.message`, then:

   | WHERE | | value |
   |---|---|---|
   | `httpStatus` | = | `$.steps.backbone.status` |
   | `errorCode` | = | `$.steps.backbone.body.errorCode` |
   | `message` | matches template | `$.steps.backbone.body.message` |

   **TAKE** `messageEn`, tick **fill {placeholders}**, and give the rule a **default** such as `"Your request cannot be processed right now."`.
4. The backend's `409 {"errorCode": "INVALID_STATE", "message": "Aplikasi LC-2026-0042 tidak dalam status DRAFT."}` now reaches the client as `Application LC-2026-0042 is not in DRAFT status.`

`backbone` is the step that called the backend; a failed step keeps its call (`status`, `headers`, `body`) at `$.steps.<step>`.

**With `snapErrorHandler`, configure it once per backend instead:** the row `@errorMap` of `SNAP_ERR_<target system>` ([§4.19](#419-snap-responses-bank-indonesia)) puts the message into `additionalInfo` of every flow calling that backend, and its conditions read the failed call directly (`$.status`, `$.body.errorCode`, `$.body.message`), whatever the step is called.

Tips:
- Match on **codes**, and use a template only for the message: the backend fills in values (`{applicationNo}`), so the text never equals the list exactly.
- A general message per code is simpler: match `errorCode` (and `service` if two backends share codes) and take `generalMessage`.
- Several entries matching is normal (one code, many messages). The most specific template comes first; **index** picks another.
- To check a rule, look at the call's **Logs** in Studio's audit trail: each lookup writes a line with the values it compared, how many entries matched and what it took.

## 5. Custom classes (Java)

> **Full step-by-step guide with five working examples, tests, API reference and troubleshooting: [CUSTOM-CLASSES.md](CUSTOM-CLASSES.md).** This section is a short overview.

Use a custom class when configuration can't express the logic. A handler is a Spring bean that implements one of three interfaces (a fourth, `BodyCodec`, changes the wire format of downstream calls, see [§4.15](#415-xml-or-soap-downstream)). Put it in `src/main/java/com/mhamzah/gateway/extension/custom/` (or any package under `com.mhamzah.gateway`), give it a bean name with `@Component("...")`, and put that name in the config column.

New classes need a **rebuild and restart**. After that, any flow can use them through a config change and a reload. If a config row references a bean that doesn't exist, the reload or startup fails with `'<name>' is not a FieldHandler bean` (or `MessageHandler` / `ErrorHandler` / `BodyCodec`).

**API cheat sheet:**

| Type | Useful methods |
|---|---|
| `ExecutionContext ctx` | `ctx.read("$.request.body.x")` (null when missing) · `ctx.lookup("CODE", value)` · `ctx.correlationId()` · `ctx.flowCode()` · `ctx.snapshot()` (copy of the whole context) |
| `MessageView message` | `message.headers()` (mutable, case-insensitive) · `message.body()` · `message.setBody(node)` |
| `GatewayResponse` | `GatewayResponse.of(status, body)` · `new GatewayResponse(status, headers, body)` |
| `GatewayError` | `throw GatewayError.of(ErrorType.X).message("…").details(List.of("…")).build()` fails the request with that error type |
| JSON (Jackson 3) | `tools.jackson.databind.JsonNode`; create values with `JsonNodeFactory.instance.stringNode(..)`, `.objectNode()`, `.numberNode(..)` |

### 5.1 `FieldHandler`: one field

Runs as step 5 of [rule evaluation](#334-rule-evaluation-order). It gets the value so far (`null` if missing) and returns the new value (`null` = missing).

```java
package com.mhamzah.gateway.extension.custom;

import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.extension.FieldHandler;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;

/** 4111111111111111 -> 411111******1111 */
@Component("maskCardNumber")
public class MaskCardNumber implements FieldHandler {

    @Override
    public JsonNode handle(JsonNode value, ExecutionContext ctx) {
        if (value == null || value.isNull()) {
            return null;
        }
        String pan = value.asString();
        if (pan.length() < 10) {
            return value;
        }
        String masked = pan.substring(0, 6) + "*".repeat(pan.length() - 10) + pan.substring(pan.length() - 4);
        return JsonNodeFactory.instance.stringNode(masked);
    }
}
```

```sql
INSERT INTO gw_mapping_rule (flow_id, phase, seq, target_type, target_path, source_path, field_handler)
SELECT id, 'FLOW_RESPONSE', 5, 'BODY', '$.card', '$.steps.card.body.pan', 'maskCardNumber' FROM gw_flow WHERE code = '...';
```

A field handler can also produce a value from nothing (rule with neither source nor constant), e.g. a generated reference number or a timestamp.

### 5.2 `MessageHandler`: headers + body

Four hook points:

| Column | Runs | `message` contains |
|---|---|---|
| `gw_flow.request_handler` | before any step | inbound headers + body (changes are visible to all rules) |
| `gw_flow_step.request_handler` | after the step's request is mapped | outgoing headers + body |
| `gw_flow_step.response_handler` | after a 2xx JSON response | downstream headers + body (changes are what gets stored) |
| `gw_flow.response_handler` | after the response is mapped | outgoing client headers + body |

Example: sign every outgoing request to a partner:

```java
@Component("partnerSigner")
public class PartnerSigner implements MessageHandler {

    private final byte[] secret;

    public PartnerSigner(@Value("${partner.signing-secret}") String secret) {
        this.secret = secret.getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public GatewayResponse handle(MessageView message, ExecutionContext ctx) {
        String payload = message.body() == null ? "" : message.body().toString();
        message.headers().put("X-Signature", hmacSha256Hex(secret, payload)); // your HMAC helper (javax.crypto.Mac)
        message.headers().put("X-Timestamp", Instant.now().toString());
        return null; // continue
    }
}
```

Only a **flow** `request_handler` may stop the flow early, by returning a response. For example, a block list:

```java
@Override
public GatewayResponse handle(MessageView message, ExecutionContext ctx) {
    if (blocked(ctx.read("$.request.body.account"))) {
        return GatewayResponse.of(403, JsonNodeFactory.instance.objectNode()
                .put("errorCode", "ACCOUNT_BLOCKED").put("correlationId", ctx.correlationId()));
    }
    return null;
}
```

A handler that throws an ordinary exception produces `HANDLER_ERROR` (500). To fail with a specific error type, throw a `GatewayError`.

### 5.3 `ErrorHandler`: error responses

**Mapping a downstream error code (the common case).** Extend `LookupErrorHandler`. You provide where the code is (a path inside `{"status":…, "headers":{…}, "body":{…}}` of the failed call) and which lookup table translates it:

```java
@Component("cardSystemErrorHandler")
public class CardSystemErrorHandler extends LookupErrorHandler {
    @Override protected String errorCodePath() { return "$.body.error.code"; }
    @Override protected String lookupCode()    { return "CARD_ERRORS"; }
}
```

```sql
INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES ('CARD_ERRORS', 'C05',
  '{"status":409,"errorCode":"CARD_BLOCKED","errorMessage":"Card is blocked"}');
UPDATE gw_flow SET error_handler = 'cardSystemErrorHandler' WHERE code = '...';
```

- It handles `DOWNSTREAM_HTTP_ERROR` and `DOWNSTREAM_BUSINESS_ERROR`. Everything else, and unknown codes, get the standard error body.
- New codes are just new `gw_lookup_entry` rows plus a reload. No code change needed.
- To change the body shape, override `buildBody(...)`.

**Fully custom error handler:**

```java
@Component("partnerErrorHandler")
public class PartnerErrorHandler implements ErrorHandler {
    @Override
    public GatewayResponse handle(GatewayError error, ExecutionContext ctx) {
        ObjectNode body = JsonNodeFactory.instance.objectNode();
        body.put("rc", error.type() == ErrorType.REQUEST_SCHEMA_INVALID ? "30" : "96");
        body.put("rcDesc", error.getMessage());
        body.put("ref", ctx.correlationId());
        return GatewayResponse.of(200, body); // this partner expects HTTP 200 with a response code
    }
}
```

`GatewayError` provides `type()`, `stepName()`, `downstreamStatus()`, `downstreamHeaders()`, `downstreamBody()`, `details()` and `clientError()`. If an error handler throws, the gateway falls back to the standard error body, so clients always get a JSON error.

---

## 6. Validation errors and how to fix them

Reload (and startup) report every problem at once. The common ones:

| Message contains | Cause | Fix |
|---|---|---|
| `has the same route as flow` | Two enabled flows with the same method and pattern (`{id}` vs `{no}` counts as the same) | Change one pattern or disable a flow |
| `http_method 'X' must be one of` | Typo / unsupported method | Use GET, POST, PUT, PATCH, DELETE |
| `path_pattern ... must start with '/'` | Missing leading slash | Add it |
| `references unknown schema` | `*_schema_code` without a `gw_json_schema` row | Insert the schema or fix the code |
| `json schema 'X': ... not a valid draft 2020-12 schema` | Broken schema JSON | Fix `schema_text` |
| `json schema 'X': $ref 'gw:Y' references unknown schema 'Y'` | A `gw:` reference to a code without a `gw_json_schema` row (often a typo or a renamed schema) | Insert schema `Y` or fix the reference |
| `json schema 'X': $ref 'gw:Y#/...' points to nothing in schema 'Y'` | The fragment after `#` does not exist in schema `Y` | Fix the fragment, e.g. `#/$defs/money` |
| `is not a FieldHandler / MessageHandler / ErrorHandler bean` | Bean name typo, or the class isn't deployed | Fix the name or deploy the class |
| `target_system 'X' is not configured` | Unknown target system | Fix the name or add a `gw_target_system` row ([4.13](#413-downstream-systems-add-one-change-its-ip--port)) |
| `target system 'X': base_url '...' must start with http:// or https://` / `has no host` / `must not contain a query` | Bad address, e.g. `10.1.1.1:9080` without `http://` | Write the full URL: `http://10.1.1.1:9080` |
| `target system 'X': Could not resolve placeholder 'Y'` | `${Y}` in `base_url` / `header_value` but no such env variable or property | Set `Y` for the app, or use a default: `${Y:value}` |
| `target system 'X' header ...: invalid header name` / `must not contain line breaks` | Header name with spaces etc., or a value with a line break | Fix the header row |
| `target system 'X' (application config): base-url is required` | `gateway.target-systems.X` in yml without `base-url` | Add `base-url`, or remove the yml entry |
| `Duplicate step name` / `step name ... must match` | Name clash or bad characters | Use unique names of letters, digits, `_`, `-` |
| `path_template variable {x} has no PATH mapping rule` | `{x}` in the template but no `PATH` rule named `x` | Add the rule (and make it `required`) |
| `references step 'x' which does not run before it` | Reads a step in the same or a later group | Give the referenced step a lower `step_order` |
| `references unknown step 'x'` | Typo, or the step is disabled | Fix the name / enable the step |
| `must set exactly one of source_path / constant_value` | Both or neither set | Keep one (or add a `field_handler`) |
| `STEP_REQUEST rule requires step_id` / `FLOW_RESPONSE rule must not have step_id` | `phase` and `step_id` don't match | Fix `step_id` or `phase` |
| `target_type QUERY is not allowed for FLOW_RESPONSE` | Responses only have body, headers and a status | Use `BODY`, `HEADER` or `STATUS` |
| `target_type STATUS is not allowed for STEP_REQUEST` | `STATUS` sets the client response's status | Put the rule on the client response (or a named one) |
| `a COPY rule takes source_path $.steps.<step>.body.<field> or $.request.body.<field>` | A copy keeps the field's place in a body, so it must come from one | Pick a body field, or use a `BODY` rule |
| `a COPY rule writes the field to the same place: target_path must be $.x` | `target_path` differs from where the field is in its body | Set it to the path shown, or use a `BODY` rule to move it |
| `a COPY rule copies the value as it is` | A converter, lookup, default, constant, error map or handler on a `COPY` rule | Use a `BODY` rule to change the value |
| `a REMOVE rule only names what to remove` | A source, constant, converter, default, lookup, handler, error map or `required` on a `REMOVE` rule | Keep only `target_path` |
| `a REMOVE rule cannot remove the whole body ($)` | `target_path` is `$` | Name a field (`$.x`), or don't write the body |
| `'…' is not a header name (or start it with $ for a body field)` | A `REMOVE` target that is neither a `$.` path nor a header name | Fix the name |
| `target_type COPY is not allowed` | Database and file storage steps take named parameters, not a body | Use `BODY` rules there |
| `Invalid HTTP status for STATUS` (500 `GW-500-MAPPING`) | A `STATUS` rule gave something other than a whole number from 100 to 599 | Check its source, lookup or constant |
| `target has N [*] but source has M` | Array shapes don't match | Use the same number of `[*]`, or none in the target |
| `a wildcard source cannot be written to a HEADER target` | Arrays can't go into headers / query / path | Pick one element (`[0]`) instead |
| `converter '...'` | Unknown converter or wrong arguments | See [§3.3.5](#335-converters) |
| `lookup_code 'X' has no gw_lookup_entry rows` | No rows for that table | Insert the lookup rows |
| `condition_expr` / `success_expr` + `not allowed` | Method call, `T(...)` etc. | Use only the [allowed operators](#36-expressions-condition_expr-success_expr) |
| `source_path must start with $.request, $.steps or $.correlationId` | Typo in the root | Fix the path |
| `schema_validation 'X' is not one of` / `response_validation 'X' must be INHERIT, ON or OFF` | Typo in the validation mode | Use BOTH, REQUEST, RESPONSE or NONE (flow), INHERIT, ON or OFF (step) |
| `error map 'X': entries must be a JSON array of objects` / `entries are not valid JSON` | The pasted error list is not `[{...}, {...}]` | Fix the JSON in Studio → Error maps (the screen shows the parse error) |
| `error_map_code 'X' is not an error map` | The rule names a map that does not exist (renamed or deleted) | Create the map or pick another on the rule |
| `takes its value from the map: leave source_path and constant_value empty` | An error map rule also has a source or constant | Remove the source / constant |
| `error_map_output ... is required` / `error_map_where needs at least one condition` | The rule has no TAKE field or no WHERE condition | Pick the output field; add a condition |
| `condition on 'x' must set exactly one of source / value` / `match '...' must be equals or template` | A condition without a value, with both, or an unknown match type | Give each condition one `$.` path or one constant; match `equals` or `template` |
| `error_map_index must be 0 or more` | Negative index | Use 0 (the best match), 1, … |
| `tls_mode INSECURE is not allowed here (gateway.tls.allow-insecure=false)` | A target system trusts any certificate on a gateway that forbids it (production) | Use `VERIFY`, or `CUSTOM` with the server's CA as trust store ([4.16](#416-https-downstream-certificates-and-keys)) |
| `service_code is required` / `must match ...` / `is already used by flow` | Missing or invalid SNAP service code, or a second flow of the application uses it | Give each flow its own code that matches `gateway.snap.service-code-pattern` |

The message names the flow, step or rule ID, so you can find the row: `mapping rule 36 of flow 'ACCOUNT_OVERVIEW'` is `gw_mapping_rule.id = 36`.

---

## 7. Working practices

**Moving config between environments.** Keep each integration's SQL in version control, not only in someone's SQL client. Two options:
- **Recommended:** add a Liquibase changeset under `src/main/resources/db/changelog/changes/` (see `100-dev-demo-flows.xml`). It is applied automatically and only once, in every environment.
- Or keep plain SQL scripts like [`examples/account-overview.sql`](examples/account-overview.sql) and run them through your normal DB change process.

Use `code` and step `name` (not numeric IDs) to link rows, as the examples do with `SELECT id FROM gw_flow WHERE code = ...`. IDs differ between environments.

**Oracle notes.**
- Booleans are `NUMBER(1)`: use `1` / `0`.
- `schema_text` is a CLOB; inserting literals up to 4000 characters is fine.
- The tutorial script's `VALUES (...) AS r(...)` shortcut is PostgreSQL syntax. On Oracle, write one `INSERT ... SELECT` per rule.

**Checklist for a new integration:**
1. The target system exists in `gw_target_system` (or `application.yml`), with the right address for every environment.
2. `gw_flow` row with a unique `code` and route.
3. One `gw_flow_step` per call. Parallel calls share a `step_order`.
4. `STEP_REQUEST` rules for each step, including a `required` `PATH` rule per `{var}`.
5. `FLOW_RESPONSE` rules for the client response.
6. Optional: schema, lookups, `success_expr`, `error_handler`.
7. `make reload`, then test the happy path and at least one failure.
8. Check `gw_audit_transaction` for the requests.
