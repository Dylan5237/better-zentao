"""Expose the isolated container's MariaDB only on a dynamic local TCP port."""

import json
from pathlib import Path
import secrets
import socket
import socketserver
import subprocess
import sys
import threading

import lab


READER = "bzt_cr017_reader"
READER_FILE = "/run/bzt-cr017-reader.json"
TABLES = ("product", "productplan", "planstory", "story", "task", "project", "projectproduct",
          "projectstory", "taskteam")


def provision():
    password = secrets.token_hex(18)
    lab.sql(f"CREATE USER '{READER}'@'localhost' IDENTIFIED BY '{password}' WITH MAX_USER_CONNECTIONS 4;")
    try:
        for table in TABLES:
            lab.sql(f"GRANT SELECT ON zentao.zt_{table} TO '{READER}'@'localhost';")
        settings = {"host": "127.0.0.1", "user": READER, "password": password, "database": "zentao"}
        lab.docker("exec", "-i", lab.LAB, "sh", "-c", f"umask 077 && cat > {READER_FILE}",
                   data=json.dumps(settings).encode())
    except Exception:
        lab.sql(f"DROP USER '{READER}'@'localhost';")
        raise


def reader_config(port_file):
    lab.base_url()
    settings = json.loads(lab.docker("exec", lab.LAB, "cat", READER_FILE))
    port = int(Path(port_file).read_text(encoding="ascii").strip())
    if not 1 <= port <= 65535:
        raise ValueError("Invalid lab database port")
    return dict(settings, port=port)


def verify_reader():
    lab.base_url()
    source = b"""<?php
$config = json_decode(file_get_contents('/run/bzt-cr017-reader.json'), true, 512, JSON_THROW_ON_ERROR);
$db = new PDO('mysql:host=127.0.0.1;dbname=zentao', $config['user'], $config['password']);
if((int)$db->query('SELECT COUNT(*) FROM zt_planstory WHERE plan=17101')->fetchColumn() !== 1) exit(1);
foreach(['SELECT id FROM zt_user LIMIT 1', 'UPDATE zt_story SET status=status WHERE 1=0'] as $sql) {
    try {
        $db->query($sql);
        exit(2);
    } catch (PDOException $error) {
        if((int)$error->errorInfo[1] !== 1142) exit(3);
    }
}
echo "Reader selected the allowed relation. User-table read and update denied.\n";
"""
    print(lab.docker("exec", "-i", lab.LAB, "php", "-n", data=source).decode().strip())


class Relay(socketserver.BaseRequestHandler):
    slots = threading.BoundedSemaphore(4)

    def handle(self):
        if not self.slots.acquire(blocking=False):
            return
        try:
            self.relay()
        finally:
            self.slots.release()

    def relay(self):
        with subprocess.Popen(
            ["docker", "exec", "-i", lab.LAB, "nc", "-n", "-w", "6", "-q", "1", "127.0.0.1", "3306"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0,
        ) as process:
            self.request.settimeout(8)

            def to_database():
                try:
                    while data := self.request.recv(65536):
                        process.stdin.write(data)
                except OSError:
                    pass
                finally:
                    process.stdin.close()

            writer = threading.Thread(target=to_database, daemon=True)
            writer.start()
            try:
                while data := process.stdout.read(65536):
                    self.request.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    self.request.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                writer.join(timeout=2)
                process.kill()


def serve(port_file):
    lab.base_url()
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Relay) as relay:
        relay.daemon_threads = True
        with Path(port_file).open("x", encoding="ascii") as output:
            output.write(f"{relay.server_address[1]}\n")
        relay.serve_forever()


if __name__ == "__main__":
    if sys.argv[1:] == ["provision"]:
        provision()
    elif sys.argv[1:] == ["verify"]:
        verify_reader()
    elif len(sys.argv) == 3 and sys.argv[1] == "serve":
        serve(sys.argv[2])
    else:
        raise SystemExit("usage: python bridge.py provision | verify | serve PORT_FILE")
