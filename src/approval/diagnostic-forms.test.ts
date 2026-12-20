import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectWorkflow } from "./operation-review";

function diagnosticForms(source: string, sudoDocker: boolean) {
  return inspectWorkflow(source, { remote: false, apiReads: false, sudoDocker }).grant;
}

function decline(...sources: string[]): void {
  for (const source of sources) assert.equal(diagnosticForms(source, true), undefined, source);
}

test("no partial matches, shell state, hidden streams or dynamic words", (): void => {
  decline(
    "", "   ", "id\n", "\tunâ me", "id\r", "id\0", "id\x1b", "id\u00a0", "id\nuname", "docker\tps",
    "id;", "id;;uname", "id &&", "id || uname", "id &", "id & uname", "id |& head", "id # comment",
    "id > out", "id 2>&1", "id | head < file", "id | tail 2>/dev/null", "id <<< data", "id <<END\nEND",
    "time id", "! id", "(id)", "{ id; }", "if id; then uname; fi", "for i in a; do id; done",
    "A=1 id", "DOCKER_HOST=remote docker ps", "env id", "sh -c id", "ssh example.invalid id", "/tmp/id",
    "cd tmp; id", "set -e; id", "id && touch out", "rm out; id", "id | wc; uname; docker run image",
    "d'ock'er ps", "d\\ocker ps", "docker p\"s\"", "docker ps '", "docker ps \"", "id\\\n",
    "docker logs -n 1 $name", "docker logs -n 1 \"${name}\"", "docker logs -n 1 `id`", "id | grep $(id)",
    "id | grep \"$1\"", "id | grep <(id)", "id | grep $'x'", "id | grep $((1))", "docker logs -n 1 *",
    "docker logs -n 1 web{1,2}", "docker logs -n 1 web[1]", "docker logs -n 1 web~", "docker ps;".repeat(80) + "id",
    " ".repeat(128_001) + "id",
  );
});

test("a Docker read never grants a general Docker or sudo prefix", (): void => {
  decline(
    "sudo", "sudo id", "sudo -n journalctl -n 5 --no-pager", "sudo -n -n docker ps", "sudo -u root docker ps",
    "sudo -- docker ps", "sudo -E docker ps", "sudo -S docker ps", "sudo -n env docker ps", "sudo sudo docker ps",
    "sudo -n /tmp/docker ps", "sudo -n DOCKER_HOST=x docker ps", "sudo -n docker -H remote ps", "sudo docker version",
    "sudo docker stats --no-stream", "sudo docker ps | sudo head", "sudo docker ps; sudo sh", "sudo docker exec app id",
    "docker run image", "docker build .", "docker exec --privileged app id", "docker compose ps", "docker ps app",
    "docker ps --format '{{.Command}}'", "docker ps --format '{{json .}}'", "docker ps --unknown", "docker stats",
    "docker ps -a --filter label=secret", "docker ps --filter name=.*", "sudo docker ps --format '{{.Labels}}'",
    "docker ps -q --filter name=web --filter name=app", "sudo docker inspect web --format '{{.Config.Env}}'",
    "docker stats --no-stream=false app", "docker stats --no-stream --format x", "docker stats --no-stream a b",
    "docker inspect app", "sudo docker inspect app", "docker inspect -f '{{.Config.Env}}' app",
    "docker inspect -f '{{.State}}' app", "docker inspect -f '{{.State.Status}}{{.Config.Env}}' app",
    "docker inspect -f {{.State.Status}} app", "docker inspect -f '{{.State.Status}}' app other",
    "docker inspect -f '{{.State.Status}}' --help", "sudo docker inspect --format '{{json .}}' app",
  );
});

test("logs require a single positive decimal bound and one literal target", (): void => {
  for (const count of ["0", "-1", "+1", "01", "1.5", "2e1", "201", "1000", "all", "1 2"]) {
    decline(`docker logs --tail=${count} app`, `sudo docker logs -n '${count}' app`, `journalctl --no-pager -n '${count}'`);
  }
  decline(
    "docker logs app", "sudo docker logs app | head", "docker logs -n 1", "docker logs --tail 1 a b",
    "docker logs --tail 1 --follow", "docker logs -n 1 app -f", "docker logs --tail 1 --tail 3 app",
    "docker logs -n 1 --tail=all app", "docker logs --tail=5 ../app", "docker logs '--tail 20' app",
    "journalctl -n 10", "journalctl --no-pager", "journalctl --no-pager -n 5 -n 1", "journalctl --no-pager -n 5 -f",
    "journalctl --no-pager -n 5 --vacuum-time=1s", "journalctl -u --rotate --no-pager -n 1",
    "journalctl -n 5 --no-pager --file=other", "journalctl --no-pager -u a -u b -n 2", "journalctl --no-pager -n 1 -u",
  );
});

test("filters must only consume the current pipeline's stdin", (): void => {
  decline(
    "head", "tail -n 2 | wc", "uname; grep ok", "id | head && wc", "id | uname", "id | sudo docker ps", "id | head | docker ps",
    "id | head file", "id | tail -f", "id | tail -n +1", "id | head -n 201", "id | wc --files0-from=file",
    "id | grep -f file", "id | grep --recursive", "id | grep -i ok file", "id | grep -i -r", "id | grep '.*'",
    "id | jq -f program", "id | jq '.foo' file", "id | jq 'include \"module\"; .foo'", "id | jq 'env'",
    "id | jq '.foo | inputs'", "id | jq .foo[]", "id | sed -n '1,2w file'", "id | sed -n '1,201p'", "id | sed -n '1p' file",
    "id | awk '{print $1}' file", "id | awk \"{print $1}\"", "id | awk '{print $1;getline}'", "id | xargs id",
  );
});

test("metadata commands never inherit operand or mutation privileges", (): void => {
  decline("hostname changed", "date 12010000", "id other", "df /tmp", "free -s 1", "uname -z", "uptime extra",
    "systemctl restart app", "systemctl status app", "systemctl status --no-pager --root=/tmp app");
  for (const source of [
    "id", " id -u  ", "whoami", "pwd", "hostname", "uptime", "date", "uname -a", "uname -r", "free -h", "df -h",
    "uname -a; uptime && df -h; free -m", "systemctl is-active app.service", "systemctl status --no-pager app.service",
    "journalctl -u app.service -n 1 --no-pager", "journalctl --no-pager --lines=200", "journalctl -n 20 --no-pager -u app",
    "docker stats --no-stream", "docker stats --no-stream app", "docker ps | head -n 2 && docker ps | wc -l",
    "docker logs --tail 50 app | grep -i 'not ready' | tail -10 | wc -l", "docker ps|head|wc",
    "docker logs -n 2 app | jq -r '.[].state.status'", "docker logs -n 2 app | jq .status",
    "docker ps | sed -n '1,10p' | awk '{print $1}'", "id | grep -F value; uptime | tail -n 10",
  ]) assert.equal(diagnosticForms(source, false), "read", source);
});

test("only vetted list, status and log forms can elevate, including within a list", (): void => {
  for (const source of [
    "docker ps", "docker ps -a", "docker ps --format '{{.Names}} {{.Status}}'", "docker inspect -f '{{.State.Status}}' app",
    'docker inspect --format "{{.State.Health.Status}}" app', "docker logs --tail 1 app", "docker logs --tail=200 app-2",
    "docker logs app_2 -n 50", "docker logs -n 50 'app' | grep error | wc -l",
  ]) {
    assert.equal(diagnosticForms(source, true), "read", source);
    for (const prefix of ["sudo ", "sudo -n "]) {
      assert.equal(diagnosticForms(prefix + source, false), undefined, source);
      assert.equal(diagnosticForms(prefix + source, true), "sudo-docker", source);
    }
  }
  assert.equal(diagnosticForms("id && sudo -n docker ps | head; uname", true), "sudo-docker");
  assert.equal(diagnosticForms("id && sudo -n docker ps | head; uname", false), undefined);
});
