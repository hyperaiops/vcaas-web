import { spawnSync } from "node:child_process";

// Verifies the local MySQL 8.0 container is up, reachable, and can serve the
// app's schema. Run after `docker compose -f deploy/local/compose.envoy.yaml up -d mysql`.
//
//   node scripts/verify-mysql.mjs [--container webcontainer-mysql-1] [--timeout 60]
//
// Exits non-zero on any failure. Prints progress; never prints the password.

const options = { container: "", timeout: 60 };
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--container") options.container = args[++i];
  else if (args[i] === "--timeout") options.timeout = Number(args[++i]);
  else if (args[i] === "--help") {
    console.log("用法：node scripts/verify-mysql.mjs [--container 名称] [--timeout 秒]");
    process.exit(0);
  } else {
    console.error(`未知参数：${args[i]}`);
    process.exit(2);
  }
}

const DB = process.env.MYSQL_DATABASE || "webcontainer";
const USER = process.env.MYSQL_USER || "webcontainer";
const PASS = process.env.MYSQL_PASSWORD || "webcontainer";
const ROOT_PASS = process.env.MYSQL_ROOT_PASSWORD || "rootdev";

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 20000, ...opts });
  return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

function findContainer() {
  if (options.container) return options.container;
  const r = sh("docker", ["ps", "--format", "{{.Names}}", "--filter", "ancestor=mysql:8.0"]);
  const names = r.out.split("\n").filter(Boolean);
  if (names.length === 0) fail("未找到运行中的 mysql:8.0 容器。先 `docker compose -f deploy/local/compose.envoy.yaml up -d mysql`。");
  return names[0];
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}
function ok(msg) {
  console.log(`✓ ${msg}`);
}

const container = findContainer();
console.log(`目标容器：${container}；数据库：${DB}；用户：${USER}`);

// 1. Wait for the server to accept connections.
const deadline = Date.now() + options.timeout * 1000;
let up = false;
while (Date.now() < deadline) {
  const r = sh("docker", ["exec", container, "mysqladmin", "ping", "-h", "127.0.0.1", "-u", "root", `-p${ROOT_PASS}`, "--silent"]);
  if (r.status === 0) { up = true; break; }
  spawnSync("sleep", ["1"]);
}
if (!up) fail(`MySQL 在 ${options.timeout}s 内未就绪。`);
ok("MySQL 服务已就绪（mysqladmin ping）");

// 2. Verify the app database and user can connect.
function mysql(sql, user = "root", pass = ROOT_PASS) {
  return sh("docker", ["exec", container, "mysql", `-u${user}`, `-p${pass}`, "-N", "-B", "-e", sql]);
}
let r = mysql(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${DB}';`);
if (r.status !== 0 || !r.out.includes(DB)) fail(`数据库 ${DB} 不存在或无法查询：${r.err || r.out}`);
ok(`数据库 ${DB} 存在`);

r = mysql("SELECT 1;", USER, PASS);
if (r.status !== 0 || r.out !== "1") fail(`应用用户 ${USER} 无法连接：${r.err || r.out}`);
ok(`应用用户 ${USER} 连接成功`);

// 3. Verify server version is 8.x and charset is utf8mb4.
r = mysql("SELECT VERSION();");
const version = r.out;
if (!/^8\./.test(version)) fail(`期望 MySQL 8.x，实际：${version}`);
ok(`版本 ${version}`);

r = mysql(`SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${DB}';`);
if (!/utf8mb4/.test(r.out)) fail(`数据库字符集不是 utf8mb4：${r.out}`);
ok(`字符集 ${r.out}`);

console.log("\nMySQL 8.0 验证通过。应用连接串：");
console.log(`  DATABASE_URL=mysql://${USER}:<密码>@127.0.0.1:3306/${DB}`);
console.log("下一步：pnpm prisma db push（或 migrate）建表。");
