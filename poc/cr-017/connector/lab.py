"""Exercise CR-017 against the task-owned, loopback-only ZenTao container."""

import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


LAB = "bzt-cr017-a-62068c4b" + ("-verify" if os.getenv("BZT_CR017_VERIFY") == "1" else "")
IMAGE = "hub.zentao.net/app/zentao@sha256:01fe3eeaa4c174c12bcbd3a6a969bf7bc4283c2adc5ab0c6f64fd69dc38e3204"
ROOT = "/apps/zentao"
HERE = Path(__file__).resolve().parent
PRODUCT, PRIVATE_PRODUCT = 17001, 17002
PLAN, PRIVATE_PLAN, WRONG_PLAN, OVER_LIMIT_PLAN = 17101, 17102, 17103, 17104
STORY, PRIVATE_STORY, REDUNDANT_PLAN_ONLY = 17301, 17302, 17303
TASK, PRIVATE_TASK, CROSS_PRODUCT_TASK, UNLINKED_TASK = 17401, 17402, 17403, 17404
RESTRICTED_TASK, RESTRICTED_PRIVATE_TASK = 17405, 17406
PROJECT, EXECUTION, PRIVATE_EXECUTION = 17201, 17202, 17203
GROUP = 17001
EMPLOYEE, RESTRICTED, UNGROUPED = "bzt_cr017_employee", "bzt_cr017_restricted", "bzt_cr017_ungrouped"
LAB_PASSWORD = "/run/bzt-cr017-fixture-password"
REVOCABLE = "bzt_cr017_revocable"
REVOCATION_GROUP = 17002


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def docker(*args, data=None):
    process = subprocess.run(
        ["docker", *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=60, check=False,
    )
    if process.returncode:
        raise RuntimeError(f"Docker operation failed ({args[0]}, exit {process.returncode})")
    return process.stdout


def base_url():
    labels = json.loads(docker("inspect", "--format", "{{json .Config.Labels}}", LAB))
    image = docker("inspect", "--format", "{{.Config.Image}}", LAB).decode().strip()
    port = docker("port", LAB, "80/tcp").decode().strip()
    if labels.get("bzt.cr017") != "62068c4b" or image != IMAGE:
        raise RuntimeError("Unexpected lab container")
    if not re.fullmatch(r"127\.0\.0\.1:[0-9]+", port):
        raise RuntimeError("Expected a single loopback port")
    return f"http://{port}"


def opener(installation=False):
    handlers = [urllib.request.ProxyHandler({}), NoRedirect()]
    if installation:
        handlers.append(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    return urllib.request.build_opener(*handlers)


def get(url, path, *, token=None, body=None, form=None, session=None, headers=None, timeout=8):
    headers = dict(headers or {})
    if token:
        headers["Token"] = token
    if body is not None:
        body = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if form is not None:
        body = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        headers["X-Requested-With"] = "XMLHttpRequest"
        headers["X-Zin"] = "true"
        headers["Referer"] = url + path
    request = urllib.request.Request(url + path, data=body, headers=headers)
    try:
        response = (session or opener()).open(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        payload = response.read(4_000_001)
        if len(payload) > 4_000_000:
            raise RuntimeError("Lab response exceeds byte limit")
        try:
            payload = json.loads(payload)
        except (ValueError, UnicodeError):
            payload = None
    return response.status, payload


def login(url, account=EMPLOYEE):
    password = docker("exec", LAB, "cat", LAB_PASSWORD).decode().strip()
    status, body = get(url, "/api.php/v1/tokens", body={"account": account, "password": password})
    if status not in (200, 201) or not isinstance(body, dict) or not body.get("token"):
        raise RuntimeError(f"Synthetic native login failed (HTTP {status})")
    return body["token"]


def sql(statement):
    base_url()
    return docker("exec", "-i", LAB, "mysql", "-N", "zentao", data=statement.encode()).decode()


def initialize(url):
    if sql("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'zentao';").strip() != "0":
        raise RuntimeError("Native setup requires the empty lab database")
    db_password = secrets.token_hex(18)
    sql("CREATE USER IF NOT EXISTS 'bzt_cr017_app'@'localhost'; "
        f"ALTER USER 'bzt_cr017_app'@'localhost' IDENTIFIED BY '{db_password}'; "
        "GRANT ALL ON zentao.* TO 'bzt_cr017_app'@'localhost';")
    session = opener(installation=True)

    def wizard(step, form=None):
        status, result = get(url, f"/install.php?m=install&f={step}", form=form, session=session,
                             timeout=35 if step == "step5" else 8)
        if status != 200 or (form is not None and
                             (not isinstance(result, dict) or result.get("result") != "success")):
            result_fields = sorted(result) if isinstance(result, dict) else []
            raise RuntimeError(f"Native installation step {step} failed (HTTP {status}, fields {result_fields})")
        return result

    wizard("index")
    wizard("license")
    wizard("step1")
    wizard("step2", {
        "dbDriver": "mysql", "dbHost": "127.0.0.1", "dbPort": "3306", "dbName": "zentao",
        "dbUser": "bzt_cr017_app", "dbPassword": db_password, "dbPrefix": "zt_", "dbEncoding": "utf8mb4",
        "defaultLang": "en",
    })
    wizard("showTableProgress")
    for _ in range(150):
        progress = wizard("ajaxCreateTable")
        if not isinstance(progress, dict) or progress.get("result") != "success":
            raise RuntimeError("Native table initialization failed")
        if progress["allChangesExecuted"]:
            break
    else:
        raise RuntimeError("Native table initialization exceeded batch limit")
    wizard("step3")
    wizard("step4", {"mode": "ALM"})
    wizard("step5", {"company": "CR 017 Synthetic Lab", "account": "bztcr017admin",
                     "password": "A!" + secrets.token_hex(18), "flow": "full", "importDemoData": "0"})
    start, _ = get(url, "/")
    if start not in (200, 302):
        raise RuntimeError(f"Installed home failed (HTTP {start})")
    print("Native installation completed")


def seed():
    if sql(f"SELECT COUNT(*) FROM zt_user WHERE account='{EMPLOYEE}';").strip() != "0":
        raise RuntimeError("Synthetic fixture already installed")
    password = "A!" + secrets.token_hex(18)
    digest = hashlib.md5(password.encode(), usedforsecurity=False).hexdigest()
    docker("exec", "-i", LAB, "sh", "-c",
           "umask 077 && cat > /run/bzt-cr017-fixture-password", data=password.encode())
    fixture = (HERE / "fixture.sql").read_text(encoding="utf-8")
    sql(fixture.replace("__FIXTURE_PASSWORD_HASH__", digest))
    aggregate_fixture()
    print("Synthetic users, roles, products, plans, stories and tasks seeded")


def aggregate_fixture():
    sql((HERE / "aggregate-fixture.sql").read_text(encoding="utf-8"))


def extension_files():
    return sorted((HERE / "extension").rglob("*.php"))


def change_extension(install):
    base_url()
    for source in extension_files():
        target = f"{ROOT}/{source.relative_to(HERE).as_posix()}"
        existing = docker("exec", LAB, "sh", "-c", f"if test -f {target}; then cat {target}; fi")
        if (existing or not install) and existing != source.read_bytes():
            raise RuntimeError("Installed extension differs from this checkout")
    for source in extension_files():
        target = f"{ROOT}/{source.relative_to(HERE).as_posix()}"
        if install:
            docker("exec", LAB, "mkdir", "-p", target.rsplit("/", 1)[0])
            docker("cp", str(source), f"{LAB}:{target}")
            docker("exec", LAB, "chmod", "644", target)
            docker("exec", LAB, "php", "-n", "-l", target)
        else:
            docker("exec", LAB, "rm", "--", target)
    print("Extension installed and linted" if install else "Extension files uninstalled")


def plan(url, product=PRODUCT, plan_id=PLAN, **kwargs):
    return get(url, f"/api.php/v2/productplan/bztcr017?productId={product}&planId={plan_id}", **kwargs)


def assigned(url, kind="task", product=PRODUCT, **kwargs):
    return get(url, f"/api.php/v2/my/bztcr017?productId={product}&kind={kind}", **kwargs)


def native_plan(url, plan_id, **kwargs):
    return get(url, f"/api.php/v2/productplan/view?planID={plan_id}&recPerPage=100", **kwargs)


def native_work(url, kind, **kwargs):
    return get(url, f"/api.php/v2/my/work?mode={kind}&browseType=assignedTo&recPerPage=100", **kwargs)


def rows(value, key):
    if not isinstance(value, dict):
        raise AssertionError(f"Expected native object for {key}")
    data = value.get("data", value)
    items = data[key]
    if isinstance(items, dict):
        return list(items.values())
    if isinstance(items, list):
        return items
    raise AssertionError(f"Invalid native collection {key}")


def connector_rows(result, coverage, keys):
    status, body = result
    if status != 200 or not isinstance(body, dict):
        raise AssertionError(f"Expected connector success for {coverage} (HTTP {status})")
    assert body["version"] == 1 and body["coverage"] == coverage
    assert body["completeness"] == "complete"
    assert all(set(row) == keys for row in body["rows"])
    return body["rows"]


def withheld(result, statuses):
    status, body = result
    if status not in statuses or (isinstance(body, dict) and body.get("rows")):
        raise AssertionError(f"Expected withheld response (HTTP {status})")


STORY_FIELDS = {"id", "product", "branch", "type", "status", "parent", "isParent"}
PLAN_FIELDS = STORY_FIELDS | {"title", "category", "module", "openedBy", "assignedTo", "closedReason", "deleted"}
TASK_FIELDS = {"id", "product", "branch", "project", "execution", "story", "type", "status",
               "parent", "isParent", "mode", "deadline"}


def keys(collection):
    return {int(item["id"]) for item in collection}


def aggregate_native(url):
    employee = login(url)
    statuses = {}
    for version, path in (
        (1, "products/17001/plans"), (1, "executions"), (1, "products"), (2, "users"),
        (1, "executions/17202"), (1, "executions/17202/tasks?status=all"), (1, "tasks/17401"),
        (1, "products/17001/bugs"), (1, "stories/17301"),
        (2, "my/work?mode=bug&browseType=assignedTo"), (2, "my/work?mode=requirement&browseType=assignedTo"),
    ):
        status, payload = get(url, f"/api.php/v{version}/{path}", token=employee)
        statuses[f"v{version}/{path}"] = status
        if status != 200 or not isinstance(payload, dict) or payload.get("status") == "fail":
            raise AssertionError(f"Aggregate prerequisite failed for {path} (HTTP {status})")
    assert sql("SELECT parent FROM zt_productplan WHERE id = 17101 AND product = 17001;").strip() == "17100"
    print(json.dumps(statuses))


def core_hashes():
    paths = ("www/api.php", "framework/api/router.class.php", "module/common/model.php",
             "module/user/model.php", "module/my/control.php", "module/productplan/control.php",
             "module/task/model.php", "module/story/model.php")
    return docker("exec", LAB, "sha256sum", *(f"{ROOT}/{path}" for path in paths))


def native_plan_ids(url, token):
    status, payload = native_plan(url, PLAN, token=token)
    assert status == 200 and payload.get("status") == "success"
    return keys(rows(payload, "planStories"))


def lifecycle(url):
    original = core_hashes()
    token = login(url)
    expected = native_plan_ids(url, token)
    assert expected == {STORY}
    withheld(plan(url, token=token), {403, 404})
    change_extension(True)
    parity(url)
    assert core_hashes() == original
    change_extension(False)
    withheld(plan(url, token=token), {403, 404})
    assert native_plan_ids(url, token) == expected and core_hashes() == original
    change_extension(True)
    after = connector_rows(plan(url, token=token), "planStories", PLAN_FIELDS)
    assert keys(after) == expected and core_hashes() == original
    print("Native route and eight core digests matched before installation, after removal and after reinstallation")


def scope_boundaries(url):
    if not LAB.endswith("-verify"):
        raise RuntimeError("Use the separate verification container for scope fixtures")
    token = login(url)
    sql("INSERT INTO zt_story (id,product,branch,title,type,status,vision) "
        "VALUES (17407,17001,1,'Synthetic other branch parent','story','active','rnd'), "
        "(17408,17001,0,'Synthetic same branch parent','story','active','rnd');")
    try:
        for parent in (PRIVATE_STORY, 17407):
            sql(f"UPDATE zt_story SET parent={parent} WHERE id={STORY};")
            withheld(plan(url, token=token), {409})
            withheld(assigned(url, "story", token=token), {409})
        for parent in (PRIVATE_TASK, UNLINKED_TASK):
            sql(f"UPDATE zt_task SET parent={parent} WHERE id={TASK};")
            withheld(assigned(url, token=token), {409})
        sql(f"UPDATE zt_story SET parent=17408 WHERE id={STORY}; "
            f"UPDATE zt_task SET parent={RESTRICTED_TASK} WHERE id={TASK};")
        assert connector_rows(plan(url, token=token), "planStories", PLAN_FIELDS)[0]["parent"] == 17408
        assert any(row["id"] == STORY and row["parent"] == 17408 for row in
                   connector_rows(assigned(url, "story", token=token), "directAssignedStories", STORY_FIELDS))
        assert any(row["id"] == TASK and row["parent"] == RESTRICTED_TASK for row in
                   connector_rows(assigned(url, token=token), "directAssignedStoryLinkedTasks", TASK_FIELDS))
    finally:
        sql(f"UPDATE zt_story SET parent=0 WHERE id={STORY}; "
            f"UPDATE zt_task SET parent=0 WHERE id={TASK}; DELETE FROM zt_story WHERE id IN (17407,17408);")
    print("Withheld all six slices with an out-of-scope or unresolved parent, and accepted three scoped parents")


class SqlSession:
    def __enter__(self):
        self.process = subprocess.Popen(
            ["docker", "exec", "-i", LAB, "mysql", "-N", "-B", "--unbuffered", "zentao"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.lines = Queue()

        def read_lines():
            for line in self.process.stdout:
                self.lines.put(line.strip())

        self.reader = threading.Thread(target=read_lines, daemon=True)
        self.reader.start()
        return self

    def ask(self, statement):
        if not statement.endswith(";"):
            raise ValueError("Expected complete synthetic SQL")
        self.process.stdin.write((statement + "\n").encode())
        self.process.stdin.flush()
        try:
            return self.lines.get(timeout=2)
        except Empty as error:
            raise RuntimeError("Isolated SQL barrier timed out") from error

    def __exit__(self, *_):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=2)
        self.reader.join(timeout=2)
        self.process.stdout.close()


def admitted_request(url, token, table, pending_sql, mutate):
    if not LAB.endswith("-verify"):
        raise RuntimeError("Run the locking test only in the separate verification container")
    result = Queue()

    def request():
        try:
            result.put(plan(url, token=token))
        except Exception as error:
            result.put(error)

    with SqlSession() as locked, SqlSession() as admin:
        assert admin.ask("SELECT 1;") == b"1"
        assert locked.ask(f"LOCK TABLES {table} WRITE; SELECT 1;") == b"1"
        worker = threading.Thread(target=request, daemon=True)
        try:
            worker.start()
            end = time.monotonic() + 0.5
            while True:
                entered = admin.ask("SELECT EXISTS(SELECT 1 FROM information_schema.PROCESSLIST "
                                    "WHERE USER='bzt_cr017_app' AND INFO LIKE '%ROWS EXAMINED%' "
                                    f"AND INFO LIKE '{pending_sql}');")
                if entered == b"1":
                    break
                if time.monotonic() >= end:
                    raise AssertionError("Connector admission barrier not observed")
                time.sleep(0.01)
            mutate(admin, result)
        finally:
            assert locked.ask("UNLOCK TABLES; SELECT 1;") == b"1"
            worker.join(timeout=2)
    response = result.get(timeout=2)
    if isinstance(response, Exception):
        raise response
    return response


def revocation(url):
    if not LAB.endswith("-verify"):
        raise RuntimeError("Use the separate verification container for revocation fixtures")
    sql(f"""
        INSERT IGNORE INTO zt_user (account, realname, password, role, visions, visits)
        SELECT '{REVOCABLE}', 'Synthetic Revocable', password, 'dev', 'rnd', 1
          FROM zt_user WHERE account = '{EMPLOYEE}';
        INSERT IGNORE INTO zt_group (id,name,role,acl,vision)
        VALUES ({REVOCATION_GROUP}, 'Synthetic revocation role', 'dev', '', 'rnd');
        INSERT IGNORE INTO zt_grouppriv (`group`,module,method)
        SELECT {REVOCATION_GROUP},module,method FROM zt_grouppriv WHERE `group`={GROUP};
        INSERT IGNORE INTO zt_usergroup (account,`group`) VALUES ('{REVOCABLE}',{REVOCATION_GROUP});
    """)
    token = login(url, REVOCABLE)
    assert keys(connector_rows(plan(url, token=token), "planStories", PLAN_FIELDS)) == {STORY}

    def revoke(admin, _result):
        assert admin.ask(f"DELETE FROM zt_usergroup WHERE account='{REVOCABLE}' "
                         f"AND `group`={REVOCATION_GROUP}; SELECT ROW_COUNT();") == b"1"

    response = admitted_request(url, token, "zt_planstory", "%zt_planstory%", revoke)
    withheld(response, {403})
    assert response[1]["gaps"] == ["native_feature_policy_changed"]
    newly_issued = login(url, REVOCABLE)
    for session in (token, newly_issued):
        withheld(plan(url, token=session), {403})
        withheld(native_plan(url, PLAN, token=session), {403})
        withheld(native_work(url, "task", token=session), {403})
    print("Observed candidate read after admission, revoked group, and confirmed zero rows for in-flight and later tokens")


def moved_relation(url):
    if not LAB.endswith("-verify"):
        raise RuntimeError("Use the separate verification container for scope fixtures")
    token = login(url)
    assert keys(connector_rows(plan(url, token=token), "planStories", PLAN_FIELDS)) == {STORY}

    def move(admin, _result):
        assert admin.ask(f"DELETE FROM zt_planstory WHERE plan={PLAN} AND story={STORY}; "
                         "SELECT ROW_COUNT();") == b"1"

    try:
        response = admitted_request(url, token, "zt_user", "%SELECT id, visions FROM %zt_user%", move)
        withheld(response, {409})
        assert response[1]["gaps"] == ["read_scope_changed"]
    finally:
        sql(f"INSERT IGNORE INTO zt_planstory (plan,story,`order`) VALUES ({PLAN},{STORY},1);")
    print("Observed post-read check, changed plan relation, and confirmed zero rows for the outdated result")


def budgets(url):
    if not LAB.endswith("-verify"):
        raise RuntimeError("Use the separate verification container for budget fixtures")
    token = login(url)
    started = time.monotonic()

    def wait_for_timeout(_admin, result):
        until = time.monotonic() + 1.15
        while result.empty() and time.monotonic() < until:
            time.sleep(0.01)

    response = admitted_request(url, token, "zt_planstory", "%zt_planstory%", wait_for_timeout)
    withheld(response, {503})
    assert response[1]["gaps"] == ["read_time_budget"]
    duration = round((time.monotonic() - started) * 1000)
    sql("INSERT INTO zt_planstory (plan,story,`order`) SELECT 17105,30000+seq,seq FROM seq_1_to_2600;")
    try:
        assert keys(rows(native_plan(url, 17105, token=token)[1], "planStories")) == set()
        response = plan(url, plan_id=17105, token=token)
        withheld(response, {503})
        assert response[1]["gaps"] == ["read_row_budget_or_warning"]
    finally:
        sql("DELETE FROM zt_planstory WHERE plan=17105 AND story BETWEEN 30001 AND 32600;")
    print(json.dumps({"locked_read_response_ms_upper_bound": duration, "scan_budget_withheld": True}))


def parity(url):
    """Compare responses in memory and print only fixture assertions and aggregates."""
    employee = login(url)
    restricted = login(url, RESTRICTED)
    ungrouped = login(url, UNGROUPED)
    withheld(plan(url), {401, 403})
    withheld(plan(url, token=secrets.token_hex(16)), {401, 403})
    withheld(plan(url, token=ungrouped), {401, 403})
    withheld(assigned(url, token=ungrouped), {401, 403})
    withheld(plan(url, token=employee, headers={"Cookie": "za=irrelevant"}), {400})
    withheld(get(url, f"/api.php/v2/my/bztcr017?productId={PRODUCT}&kind=story&account=other",
                 token=employee), {400})
    withheld(plan(url, product=f"{PRODUCT}0", token=employee), {403, 404})
    withheld(plan(url, plan_id=WRONG_PLAN, token=employee), {409, 422, 503})
    withheld(plan(url, plan_id=OVER_LIMIT_PLAN, token=employee), {409, 422, 503})

    expected = rows(native_plan(url, PLAN, token=employee)[1], "planStories")
    actual = connector_rows(plan(url, token=employee), "planStories", PLAN_FIELDS)
    assert keys(expected) == keys(actual) == {STORY}
    assert keys(expected).isdisjoint({REDUNDANT_PLAN_ONLY})
    expected_by_id = {int(item["id"]): item for item in expected}
    for row in actual:
        orig = expected_by_id[row["id"]]
        assert all(int(orig[key]) == row[key] for key in ("product", "branch", "module"))
        assert all(orig[key] == row[key] for key in ("status", "type", "title", "category", "closedReason"))
    assert connector_rows(plan(url, plan_id=17105, token=employee), "planStories", PLAN_FIELDS) == []
    withheld(plan(url, PRIVATE_PRODUCT, PRIVATE_PLAN, token=restricted), {403, 404})
    private = connector_rows(plan(url, PRIVATE_PRODUCT, PRIVATE_PLAN, token=employee),
                             "planStories", PLAN_FIELDS)
    assert keys(private) == keys(rows(native_plan(url, PRIVATE_PLAN, token=employee)[1],
                                     "planStories")) == {PRIVATE_STORY}
    private_status, private_native = native_plan(url, PRIVATE_PLAN, token=restricted)
    assert private_status == 200 and private_native["status"] == "fail" and not private_native.get("planStories")

    actual = connector_rows(assigned(url, "story", token=employee),
                            "directAssignedStories", STORY_FIELDS)
    expected = rows(native_work(url, "story", token=employee)[1], "stories")
    assert keys(actual) == {int(item["id"]) for item in expected if int(item["product"]) == PRODUCT}
    assert keys(actual) == {STORY, REDUNDANT_PLAN_ONLY}
    expected_by_id = {int(item["id"]): item for item in expected}
    for row in actual:
        orig = expected_by_id[row["id"]]
        assert all(int(orig[key]) == row[key] for key in ("product", "branch"))
        assert all(orig[key] == row[key] for key in ("type", "status"))
    tasks = connector_rows(assigned(url, token=employee),
                           "directAssignedStoryLinkedTasks", TASK_FIELDS)
    native_tasks = rows(native_work(url, "task", token=employee)[1], "tasks")
    assert keys(tasks) == keys(native_tasks) & {TASK, PRIVATE_TASK}
    assert keys(tasks) == {TASK, PRIVATE_TASK}
    assert keys(tasks).isdisjoint({CROSS_PRODUCT_TASK, UNLINKED_TASK})
    assert all(row["product"] == PRODUCT and row["story"] == STORY for row in tasks)
    native_by_id = {int(item["id"]): item for item in native_tasks}
    for row in tasks:
        orig = native_by_id[row["id"]]
        assert all(int(orig[key]) == row[key] for key in ("project", "execution", "story"))
        assert all(orig[key] == row[key] for key in ("type", "status", "deadline"))
    private_tasks = connector_rows(assigned(url, product=PRIVATE_PRODUCT, token=employee),
                                  "directAssignedStoryLinkedTasks", TASK_FIELDS)
    assert keys(private_tasks) == {CROSS_PRODUCT_TASK}
    withheld(assigned(url, product=PRIVATE_PRODUCT, token=restricted), {403})
    denied = connector_rows(assigned(url, token=restricted),
                            "directAssignedStoryLinkedTasks", TASK_FIELDS)
    assert keys(denied) == {RESTRICTED_TASK}
    restricted_native = rows(native_work(url, "task", token=restricted)[1], "tasks")
    assert keys(restricted_native) == {RESTRICTED_TASK}
    print(json.dumps({"plan_rows": len(private), "story_rows": len(actual),
                      "task_rows": len(tasks), "distinct_cross_product_task_rows": len(private_tasks)}))


if __name__ == "__main__":
    actions = {"initialize": lambda: initialize(base_url()), "seed": seed,
               "aggregate-fixture": aggregate_fixture, "aggregate-native": lambda: aggregate_native(base_url()),
               "install": lambda: change_extension(True), "uninstall": lambda: change_extension(False),
               "parity": lambda: parity(base_url()), "lifecycle": lambda: lifecycle(base_url()),
               "revocation": lambda: revocation(base_url()),
               "scope-boundaries": lambda: scope_boundaries(base_url()),
               "moved-relation": lambda: moved_relation(base_url()),
               "budgets": lambda: budgets(base_url())}
    if len(sys.argv) != 2 or sys.argv[1] not in actions:
        raise SystemExit("usage: python lab.py " + "|".join(actions))
    actions[sys.argv[1]]()
