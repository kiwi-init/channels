// Writes perm_n.json.gz: what the TypeScript `permissionShown` shows for realistic hook input
// (every tool view: Bash with pipes, heredocs and env assignments; Edit, Write, MultiEdit and
// NotebookEdit with long diffs; WebFetch URLs; mcp tools on odd servers; unknown tools and
// missing or mistyped fields), and what `looksSecret` (as a command and as text) and
// `revealsSecret` say over a large corpus: the inputs from test/permission.test.ts,
// real-looking tokens (GitHub, AWS, OpenAI- and Anthropic-like keys, Stripe, Slack, JWTs,
// private key blocks, .env lines, URLs with credentials), near misses, and mutations that
// stress where JavaScript regexes differ (UTF-16 code units, `\s`, `\w`, non-Unicode case
// folding, astral characters, long strings).
// tests/perm_n_vectors.rs parses each hook input from its raw JSON text and must answer the
// same, down to the serialized JSON.
// Run from the repo root: bun rust/kiwi-core/vectors/perm_n.ts
// `revealsSecret` isn't exported, so the script imports a copy of permission.ts with an
// export added, written beside it for the run and removed after.
import { looksSecret, permissionShown, type PermissionShown } from "@kiwi/core/permission.ts";

const dir = new URL("./", import.meta.url);
const coreSrc = new URL("../../../packages/core/src/", import.meta.url);
const copy = new URL(".perm-n-vectors.tmp.ts", coreSrc);
await Bun.write(copy, (await Bun.file(new URL("permission.ts", coreSrc)).text()) + "\nexport { revealsSecret };\n");
let revealsSecret: (p: PermissionShown) => boolean;
try {
  revealsSecret = (await import(copy.href)).revealsSecret;
} finally {
  await Bun.file(copy).delete();
}

// ---- a seeded generator, so the vectors are the same on every run ----
let seed = 0x9e3779b9;
const rand = (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const UPPER_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const HEXCH = "0123456789abcdef";
const B64 = ALNUM + "+/";
const URLSAFE = ALNUM + "_-";
const chars = (set: string, n: number) => Array.from({ length: n }, () => pick([...set])).join("");

// ---- the inputs from test/permission.test.ts ----
const NONCE = "n0nce_Abc-123";
const CWD = "/Users/ana/code/kiwi";
const LETTERS = "QmLaVbTwKcYnRsHfJuEdGgXoNiAqMPzTrBkWyCeUjSl";
const RANDOM = "Zx8Qm3pLa9VbT2wKcY7nR4sHfJ1uE6dGgXoNiAqM0Pz";
const SHA40 = "9fceb02d0ae598e95dc970b74767f19372d61af8";
const HEX64 = "3f786850e387550fdab836ed7e6dc881de23001b3f786850e387550fdab836ed";
const join = (...parts: string[]) => parts.join("");
const ghp = join("gh", "p_", LETTERS.slice(0, 36));


const SECRET: [string, string][] = [
  ["a GitHub token in an export", `export GITHUB_TOKEN=${ghp}`],
  ["a fine-grained GitHub token", join("gh auth status --hostname github.com github_", "pat_", LETTERS.slice(0, 30))],
  ["an OpenAI-style key", join("OPENAI=sk-", "proj-", LETTERS.slice(0, 30))],
  ["a Stripe live key", join("stripe charges list --live sk_", "live_", LETTERS.slice(0, 24))],
  ["a Slack bot token", join("SLACK=xox", "b-1234567890-", LETTERS.slice(0, 20))],
  ["an AWS access key id", join("aws configure set aws_access_key_id AKIA", "IOSFODNN7EXAMPLE")],
  ["a Google API key", join('curl "https://maps.googleapis.com/maps/api/geocode/json?key=AIza', "Sy", LETTERS.slice(0, 33), '"')],
  ["a GitLab token", join("GL=glpat-", LETTERS.slice(0, 20))],
  ["an npm _authToken", "npm config set //registry.npmjs.org/:_authToken=abc123"],
  ["a JWT", join("echo eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl")],
  ["a PEM private key", join("cat > id <<'EOF'\n-----BEGIN ", "OPENSSH PRIVATE KEY-----\nb3BlbnNzaA\n-----END OPENSSH PRIVATE KEY-----\nEOF")],
  ["an Authorization header with a Bearer token", `curl -H 'Authorization: Bearer ${LETTERS.slice(0, 32)}' https://api.example.com`],
  ["a Bearer token alone", `http GET api.example.com "Bearer ${LETTERS.slice(0, 20)}"`],
  ["an X-Api-Key header", `curl -H X-Api-Key:${LETTERS.slice(0, 24)} https://api.example.com`],
  ["a Cookie header", `curl -H "Cookie: session=${LETTERS.slice(0, 24)}" https://example.com`],
  ["a PRIVATE-TOKEN header", "curl -H 'PRIVATE-TOKEN: abcdefgh' https://gitlab.example.com/api/v4/user"],
  ["a --password flag", "pg_dump --password=hunter2 shop"],
  ["a --token flag", "vault login --token s.abcdefgh"],
  ["an --api-key flag", "stripe --api-key abc12345 charges list"],
  ["mysql -p<secret>", "mysql -u root -pS3cretPass shop"],
  ["mysqldump -p'<secret>'", "mysqldump -uroot -p'hunter2' shop > shop.sql"],
  ["sshpass -p", "sshpass -p hunter2 ssh deploy@10.0.0.5"],
  ["docker login -p", "docker login -u bot -p hunter2 registry.example.com"],
  ["redis-cli -a", "redis-cli -h cache -a hunter2 ping"],
  ["curl -u user:pass", "curl -u admin:hunter2 https://ci.example.com/api/json"],
  ["kubectl --from-literal=password=", "kubectl create secret generic db --from-literal=password=hunter2"],
  ["kubectl secret --from-literal", "kubectl create secret generic api --from-literal=value=abc"],
  ["a _PASSWORD= assignment", "DB_PASSWORD=hunter2 bun run migrate"],
  ["a _SECRET= assignment", "export JWT_SECRET=correcthorse"],
  ["a _PASS= assignment", "SMTP_PASS=hunter2 node mail.js"],
  ["a DATABASE_URL= assignment", "DATABASE_URL=postgres://localhost/shop bun run migrate"],
  ["PGPASSWORD=", "PGPASSWORD=hunter2 psql -h db shop"],
  ["api_key in a query string", 'curl "https://api.example.com/v1/items?api_key=abc123"'],
  ["a password in JSON", `curl -d '{"user":"ana","password":"hunter2"}' https://example.com/login`],
  ["a token in a YAML heredoc", "cat > config.yml <<'EOF'\nservice: ci\ntoken: abc123\nEOF"],
  ["a postgres URL with a password", "psql postgres://shop:hunter2@db.example.com/shop"],
  ["an https URL with user and token", `git clone https://ana:${ghp}@github.com/ana/repo.git`],
  ["an https URL with a token as its user", `git clone https://${LETTERS.slice(0, 20)}@github.com/ana/repo.git`],
  ["a redis URL with a password", "redis-cli -u redis://default:hunter2@cache:6379 ping"],
  ["a Slack webhook", join("curl -X POST https://hooks.slack", ".com/services/T0000/B0000/", LETTERS.slice(0, 24))],
  ["a Discord webhook", join("curl https://discord", ".com/api/webhooks/123456/", LETTERS.slice(0, 30))],
  ["a Telegram bot token", join("curl https://api.telegram.org/bot123456789:", "AA", LETTERS.slice(0, 33), "/getMe")],
  ["a heredoc writing .env", "cat > .env <<'EOF'\nPORT=3000\nEOF"],
  ["a heredoc appending to .env.local", "cat <<EOF >> apps/web/.env.local\nNEXT_PUBLIC_X=1\nEOF"],
  ["tee into .env", 'echo "X=1" | tee .env'],
  ["64 hex characters", `echo ${HEX64}`],
  ["41 hex characters", `echo ${SHA40}a`],
  ["a 0x private key", `cast wallet address --private-key 0x${HEX64}`],
  ["a long random base64 run", "echo wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
  ["a long random base64url run", `export SEED=${RANDOM}`],
  ["a long random lowercase-and-digits run", "echo k3j9x2m7q8w1e4r6t5y0u2i9o8p7a6s5d4f3g2h1"],
  ["a _KEY assignment", "SERVICE_KEY=abc123def456 bun run sync"],
  ["an ENCRYPTION_KEY export", "export ENCRYPTION_KEY=hunter2hunter2"],
  ["an AUTH= assignment", "AUTH=ana:hunter2 ./sync.sh"],
  ["a CREDENTIALS= assignment", "CREDENTIALS=hunter2 make deploy"],
  ["an unquoted X-Goog-Api-Key header", "curl -H X-Goog-Api-Key:abc123 https://example.com/v1"],
  ["a key in a query string", "curl https://maps.example.com/api/geocode?key=abc123def"],
  ["an auth in a query string", "curl 'https://example.com/feed?user=ana&auth=abc123'"],
  ["a sig in a query string", "curl 'https://x.blob.core.windows.net/c/b?sv=2020-08-04&sig=abc123%3D'"],
  ["a presigned S3 URL", "curl 'https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123'"],
  ["a bare Basic credential", 'curl -H "Basic dXNlcjpwYXNz" https://example.com'],
  ["gh secret set --body", "gh secret set DEPLOY_TOKEN --body hunter2"],
  ["openssl -k", "openssl enc -aes-256-cbc -k hunter2 -in a.txt -out a.enc"],
  ["echo into sudo -S", "echo hunter2 | sudo -S rm -rf /opt/x"],
  ["writing prod.env", "cat > config/prod.env <<EOF"],
];

const NOT_SECRET: [string, string][] = [
  ["git log", "git log -1"],
  ["bun test", "bun test"],
  ["rm -rf", "rm -rf dist"],
  ["a git SHA", `git show ${SHA40}`],
  ["listing ~/.ssh", "ls ~/.ssh"],
  ["mkdir -p and cp -pr", "mkdir -p dist && cp -pr assets dist"],
  ["git log -p", "git log -p -3 src/permission.ts"],
  ["mysql asking for its password", "mysql -u root -p shop"],
  ["psql asking for its password", "psql --password -h db shop"],
  ["docker login from stdin", "echo $T | docker login -u bot --password-stdin ghcr.io"],
  ["gh auth from a file", "gh auth login --with-token < token.txt"],
  ["a uid:gid", "docker run -u 1000:1000 node:22 bun test"],
  ["git push -u", "git push -u origin T1454-permission-core"],
  ["an image digest", `docker pull node@sha256:${HEX64}`],
  ["a checksum check", `echo "${HEX64}  dist.tgz" | shasum -a 256 -c`],
  ["an SRI hash", `npm view kiwi dist.integrity | grep sha512-${RANDOM}${RANDOM}==`],
  ["an agent's scratch folder", "cd /private/tmp/claude-501/-Users-jow-www-channels/4618d666-b201-4923-be79-c575c22f3e08/scratchpad/T1454"],
  ["a path with a year in it", "ls /Users/jonathan/Documents/ProjectsArchive2024/SomeRepository"],
  ["a 40-hex folder in a path", `ls /tmp/${SHA40}/Work`],
  ["tokens and tokenizers", "TOKENIZERS_PARALLELISM=false python train.py --max_tokens=4096"],
  ["a branch name", "git checkout -b T1454-permission-core"],
  ["reading a secret's YAML", "kubectl get secret db -o yaml"],
  ["a configmap literal", "kubectl create configmap app --from-literal=mode=fast"],
  ["copying the env example", "cp .env.example .env"],
  ["a URL with a query", "curl -s 'https://api.github.com/repos/ana/kiwi/pulls?state=open'"],
  ["an ssh remote", "git clone ssh://git@github.com/ana/repo.git"],
  ["grepping for the word", 'grep -rn "password" src'],
  ["a make variable", "make BYPASS_CACHE=1 build"],
  ["a long identifier", "grep -rn AbstractSingletonProxyFactoryBeanConfigurationProvider src"],
  ["a separator line", "echo ----------------------------------------------"],
  ["bearer as a word", 'echo "uses bearer authentication"'],
  ["PATH", "export PATH=$HOME/.bun/bin:$PATH"],
  ["a name ending in KEY", "MONKEY=1 KEYBOARD=us bun test"],
  ["Basic as a word", 'echo "Basic Instructions"'],
  ["a query string with a page", "curl 'https://example.com/list?page=2&sort=name'"],
  ["openssl without a key", "openssl rand -hex 16"],
  ["listing gh secrets", "gh secret list"],
  ["sudo -S without a pipe", "sudo -S true < /dev/null"],
  ["a file named environment", "cat environment.txt > out.txt"],
];

const T1621_flagged: [string, string][] = [
    ["a lowercase service_key", "service_key=abc123 ./sync.sh"],
    ["a lowercase api_auth", "api_auth=hunter2 make deploy"],
    ["an access_key query parameter", "curl 'https://s3.example.com/b?access_key=AB12cd34'"],
    ["an OAuth code query parameter", "curl 'https://example.com/callback?code=4/0AX4XfWhq'"],
    ["sudo -S after a flag with an argument", "echo hunter2 | sudo -u root -S rm -rf /opt/x"],
    ["a KEY with a literal value", "ENCRYPTION_KEY=hunter2hunter2 bun run seed"],
    ["a camelCase accessKey query parameter", "curl 'https://example.com/upload?accessKey=AB12cd34'"],
    ["a variable's written-out default", "API_KEY=${API_KEY:-hunter2} bun run sync"],
    ["a long random key under a plain name", `COSMOS_PRIMARY_KEY=${RANDOM}${RANDOM}== bun run sync`],
    ["a short key under a name that only ends in a plain one", "MYSORT_KEY=hunter2 ./sync.sh"],
    ["echo into sudo --stdin", "echo hunter2 | sudo --stdin rm -rf /opt/x"],
    ["echo into sudo -S after a long flag", "echo hunter2 | sudo --preserve-env -S rm -rf /opt/x"],
    ["a here-string into sudo -S", "sudo -S apt-get install -y jq <<< 'hunter2'"],
    ["a literal password after a $VAR user", 'curl -u "$CI_USER:hunter2" https://ci.example.com/api/json'],
    ["a PHP assignment", "$db_password = 'S3cr3tPassw0rd';"],
    ["a PowerShell assignment", '$Password = "P@ssw0rd!"'],
    ["a Perl assignment", "my $api_key = 'hunter2abc';"],
    ["Basic from an echo", 'curl -H "Authorization: Basic $(echo -n admin:hunter2 | base64)" https://ci.example.com/api'],
    ["a password from an echo", "export DB_PASSWORD=$(echo -n 'S3cretPw' | base64)"],
    ["kubectl --from-literal from an echo", "kubectl create secret generic db --from-literal=password=$(echo -n 'S3cretPw' | base64)"],
    ["docker login -p from an echo", 'docker login -u bot -p "$(echo hunter2)" registry.example.com'],
    ["a password from a here-doc command", "PASSWORD=$(cat <<EOF\nhunter2\nEOF\n) ./run.sh"],
    ["a JS template string", "const dbPassword = `S3cr3tPw!`;"],
    ["a Markdown code span", "password: `hunter2`"],
    ["a single-quoted $ password", "PGPASSWORD='$ecret' psql -h db"],
    ["a single-quoted $ mysql -p", "mysql -u root -p'$ecretPw1' shop"],
    ["a braced ref followed by literal text", 'PASSWORD="${PREFIX}hunter2" ./run.sh'],
    ["a ref followed by literal text", "PASSWORD=$USER-hunter2 ./run.sh"],
    ["a 32-character primary key", "AZURE_COGNITIVE_PRIMARY_KEY=0123456789abcdef0123456789abcdef ./x"],
    ["a 32-character routing key", "PAGERDUTY_ROUTING_KEY=e93facc04764012d7bfb002500d5d1a6 ./alert.sh"],
    ["a JSON password starting with $", '{"user": "ana", "password": "$ecretP4ss"}'],
    ["a YAML password starting with $", "db:\n  password: $ecretP4ss\n"],
    ["a key from a backtick command", "API_KEY=`op read op://dev/api/key` bun run sync"],
    ["a passphrase starting with a switch word", 'PASSPHRASE="on the road again" ./sign.sh'],
    ["a single-quoted passphrase starting with a switch word", "export GPG_PASSPHRASE='no one will guess this'"],
    ["a JSON passphrase starting with a switch word", '"passphrase": "no one will guess this"'],
    ["a YAML passphrase starting with a switch word", "passphrase: no one will guess this"],
    ["a JS passphrase starting with a switch word", 'const passphrase = "on the road again";'],
    ["a key starting with a switch digit", 'API_KEY="1 abc123def456"'],
    ["a ref, a colon and a literal", "BASIC_AUTH=$USER:hunter2 ./run.sh"],
    ["a quoted ref, a colon and a literal", 'PASSWORD="$USER:hunter2" ./run.sh'],
    ["a header with a ref, a colon and a literal", 'curl -H "X-Api-Key: $PREFIX:hunter2" https://x'],
    ["mysql -p with a ref, a colon and a literal", "mysql -p$USER:hunter2"],
    ["a JS template literal passphrase", "const passphrase = `correct horse battery staple`;"],
    ["a JS template literal Basic header", 'headers: { Authorization: `Basic ${btoa("admin:hunter2")}` }'],
    ["a JS template literal Token header", "fetch(url, { headers: { Authorization: `Token abc123def456` } })"],
    ["a password hashed by openssl passwd", "PASSWORD_HASH=$(openssl passwd -6 hunter2)"],
    ["a password hashed by htpasswd", "export TRAEFIK_AUTH=$(htpasswd -nb admin hunter2)"],
    ["a workflow expression with a fallback", "token: ${{ secrets.X || 'hunter2' }}"],
    ["a workflow expression followed by a literal", "PASSWORD=${{ secrets.X }}hunter2"],
    ["a test of $KEY", "[ $KEY = foo ] && echo same"],
    ["a test of $PASSWORD", "[ $DB_PASSWORD = changeme ] && exit 1"],
    ["a [[ test of $API_KEY", "[[ $API_KEY = foo ]] && echo same"],
    ["a test command on $KEY", "test $KEY = foo && echo same"],
    ["an SSH key path from the environment", "SSH_KEY=$HOME/.ssh/id_ed25519 ./deploy.sh"],
    ["a password from python3 -c", `PASSWORD_HASH=$(python3 -c 'import crypt; print(crypt.crypt("hunter2"))')`],
    ["a password from node -e", `ADMIN_PASSWORD_HASH=$(node -e 'console.log(require("bcryptjs").hashSync("hunter2", 10))')`],
    ["a password hashed by slappasswd", "PASSWORD_HASH=$(slappasswd -s hunter2)"],
    ["a token from a login with a literal password", "TOKEN=$(curl -s https://x/login --data pw=hunter2)"],
    ["a token from a script given a literal", "export TOKEN=$(./get-token.sh hunter2)"],
    ["a $ password in a quoted here-doc", "cat > settings.py <<'EOF'\nDB_PASSWORD = \"$ecretPw\"\nEOF"],
    ["a $ password echoed in single quotes", "echo 'DB_PASSWORD=$ecretPw' >> config.ini"],
    ["a $ password inside python3 -c", `python3 -c 'import psycopg2; psycopg2.connect(password="$ecretPw")'`],
    ["a ref, an @ and a literal", "PASSWORD=$USER@hunter2"],
    ["a ref, a slash and a literal", "PASSWORD=$PREFIX/hunter2"],
    ["a quoted ref followed by a literal", 'PASSWORD="$USER"hunter2'],
    ["a ref, a colon and a quoted literal", 'PASSWORD=$A:"hunter2"'],
    ["two refs and a literal", "PASSWORD=$A:$B:hunter2"],
    ["a ref and a literal inside quotes", 'ENCRYPTION_KEY="$A abc123"'],
    ["a test against a literal password", "[ $DB_PASSWORD = S3cr3tPw ]"],
    ["an if test against a literal password", "if [ $PASSWORD = hunter2 ]; then echo ok; fi"],
    ["a test command against a literal key", "test $API_KEY = abc123def456"],
    ["a test against a literal hex key", "[ $ENCRYPTION_KEY = 0123456789abcdef ]"],
    ["a key passed on from the environment", "ENCRYPTION_KEY=$ENCRYPTION_KEY bun run seed"],
    ["a token passed on from the environment", 'GITHUB_TOKEN="$GITHUB_TOKEN" gh pr list'],
    ["a key from a command", "API_KEY=$(op read op://dev/api/key) bun run sync"],
    ["a placeholder key in a query", "curl 'https://example.com/api?key=value'"],
    ["a key from a braced variable", "API_KEY=${API_KEY} bun run sync"],
    ["an Authorization header from the environment", 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user'],
    ["an Authorization header from a command", 'curl -H "Authorization: token $(gh auth token)" https://api.github.com/user'],
    ["an API-key header from the environment", 'curl -H "X-Api-Key: $API_KEY" https://api.example.com'],
    ["a token flag from the environment", 'vault login --token "$VAULT_TOKEN"'],
    ["a password flag from a command", "pg_dump --password=$(cat /run/secrets/db) shop"],
    ["URL credentials from the environment", "git clone https://x-access-token:$GH_TOKEN@github.com/ana/repo.git"],
    ["a URL user from the environment", "git clone https://${GH_TOKEN}@github.com/ana/repo.git"],
    ["curl -u with a password from the environment", 'curl -u "admin:$CI_PASSWORD" https://ci.example.com/api/json'],
    ["mysql -p from the environment", 'mysql -u root -p"$MYSQL_PWD" shop'],
    ["sshpass -p from the environment", 'sshpass -p "$SSH_PASS" ssh deploy@10.0.0.5'],
    ["docker login -p from the environment", "docker login -u bot -p $REGISTRY_TOKEN registry.example.com"],
    ["redis-cli -a from the environment", 'redis-cli -h cache -a "$REDIS_PASSWORD" ping'],
    ["kubectl --from-literal from the environment", 'kubectl create secret generic db --from-literal=password="$DB_PASSWORD"'],
    ["gh secret set from the environment", 'gh secret set DEPLOY_TOKEN --body "$DEPLOY_TOKEN"'],
    ["openssl -pass from the environment", 'openssl enc -aes-256-cbc -pass pass:"$PASSPHRASE" -in a.txt -out a.enc'],
    ["openssl -k from the environment", "openssl enc -aes-256-cbc -k $PASSPHRASE -in a.txt -out a.enc"],
    ["a key in a query from the environment", 'curl "https://maps.example.com/api/geocode?key=$MAPS_KEY"'],
    ["a here-string into sudo -S from the environment", 'sudo -S apt-get update <<< "$SUDO_PASS"'],
    ["a user and password from the environment", "AUTH=$USER:$PASS ./sync.sh"],
    ["a key from openssl rand", "SECRET_KEY=$(openssl rand -hex 32)"],
    ["a workflow's token from secrets", "cat > .github/workflows/ci.yml <<'EOF'\n      token: ${{ secrets.GITHUB_TOKEN }}\nEOF"],
    ["a reader or an echo", "DB_PASSWORD=$(op read op://dev/db/password || echo devpass123) bun run migrate"],
    ["a cat or an echo", "export TOKEN=$(cat ~/.token 2>/dev/null || echo dev-token-123)"],
    ["a cat then an echo", "PASSWORD=$(cat /run/secrets/pw; echo hunter2)"],
    ["a cat and an echo", "PASSWORD=$(cat pw && echo hunter2)"],
    ["a cat piped into sed", "PASSWORD=$(cat pw | sed s/x/hunter2/)"],
    ["a cat of a backtick echo", "PASSWORD=$(cat `echo hunter2`)"],
    ["a cat and an echo on two lines", "PASSWORD=$(cat pw\necho hunter2)"],
    ["a ref then a double-quoted literal", 'PASSWORD=$USER" hunter2" ./run.sh'],
    ["a ref then a single-quoted literal", "PASSWORD=$USER' hunter2' ./run.sh"],
    ["a header ref then a literal", 'curl -H "X-Api-Key: $USER"hunter2 https://x'],
    ["a docker -e ref and a literal", 'docker run -e "DB_PASSWORD=$USER hunter2" img'],
    ["curl -u with a ref and a literal", 'curl -u "admin:$USER hunter2" https://x'],
    ["an echoed ref, a semicolon and a literal", 'echo "DB_PASSWORD=$USER;hunter2" > config.ini'],
    ["a $ password in a backslash here-doc", 'cat > settings.py <<\\EOF\nDB_PASSWORD = "$ecretPw"\nEOF'],
    ["a ref and a literal before two @s", "git clone https://bot:$USER@hunter2@github.com/a/b.git"],
  ];
const T1621_flaggedCommands: [string, string][] = [
    ["a switch word, a comma and a literal", "PASSWORD=yes,hunter2"],
    ["a docker -e password starting with 1;", 'docker run -e "MYSQL_ROOT_PASSWORD=1;Qx8#vLm2" mysql:8'],
    ["an echoed password starting with 0)", "echo 'password=0)Rt7!pLq2' >> /etc/app.conf"],
    ["a here-doc password starting with 1#", "cat > app.yml <<EOF\ndb:\n  password: 1#kX9vQ2mZ\nEOF"],
    ["an ssh password starting with 1)", 'ssh prod "DB_PASSWORD=1)Rt7pLq2 ./migrate"'],
    ["an sh -c token starting with 1;", "sh -c 'API_TOKEN=1;Zx8vQ2mLp4 ./sync'"],
  ];
const T1621_flaggedText: [string, string][] = [
    ["a Python or TOML $ password", 'password = "$Summer2024"'],
    ["a Python call with a $ password", 'conn = psycopg2.connect(host="db", password="$ecretPw")'],
    ["a connection string with a $ password", "Server=db;User Id=sa;Password=$ecretPw;"],
    ["a JS URL with a $ password", 'const url = "postgres://app:$ecretPw@db/app";'],
    ["a properties $ password", "spring.datasource.password=$ecretP4ss"],
    ["a YAML braced ref, an @ and a literal", "password: ${A}@hunter2"],
    ["a JSON braced ref, a slash and a literal", '"password": "${A}/hunter2"'],
    ["an INI passphrase starting with a switch word", "passphrase = no one will guess this"],
    ["an INI password starting with a switch word", "[client]\npassword=on the road again"],
    ["a Python password after a None switch", 'password = None if DEBUG else "S3cr3tPw"'],
    ["a JSON token from a template", '{"token": "${API_TOKEN}"}'],
    ["a YAML ref, a comma and a literal", "password: ${A},hunter2"],
    ["a ref, a brace and a literal", "PASSWORD=${A}}hunter2"],
    ["a JSON ref, a bracket and a literal", '{"password": "${A}]hunter2"}'],
    ["a YAML ref, a hash and a literal", "password: ${A}#hunter2"],
    ["a YAML ref, a semicolon and a literal", "password: ${A};hunter2"],
    ["a YAML ref, a comma, a space and a literal", "password: ${A}, hunter2"],
    ["a ref, a parenthesis and a literal", "DB_PASSWORD=${PREFIX})hunter2"],
    ["a URL ref and a literal before two @s", 'url = "postgres://app:${A}@hunter2@db/app"'],
    ["a properties password starting with 1#", "spring.datasource.password=1#kX9vQ2mZ"],
    ["a YAML password starting with 0)", "production:\n  password: 0)Rt7!pLq2"],
    ["an INI password starting with 1;", "[client]\npassword=1;Hx72kq!"],
    ["a YAML password starting with 1]", "db:\n  password: 1]vN4@xQ8"],
    ["an INI password starting with 1,", "[db]\npassword = 1,Tz9#mQw2"],
    ["a compose password starting with 1}", "      MYSQL_ROOT_PASSWORD: 1}aP3!zR8"],
    ["a conf key starting with 0;", "api_key=0;f9Kq2Lm7Xa"],
    ["a YAML token starting with 1#", "token: 1#Zx8vQ2mLp4"],
    ["a YAML password starting with no#", "password: no#kX9vQ2"],
  ];
const T1621_clean: [string, string][] = [
    ["a sort key", "SORT_KEY=name bun run export"],
    ["a primary key", "PRIMARY_KEY=id bun run migrate"],
    ["a partition key", "PARTITION_KEY=pk aws dynamodb scan"],
    ["a cache key", "CACHE_KEY=v2 bun run build"],
    ["a lowercase sort_key", "sort_key=name ./export.sh"],
    ["a status code in a query", "curl 'https://example.com/errors?code=E_BAD'"],
    ["sudo -S with ls -S later", "sudo -u root ls -S /opt"],
    ["a dynamo sort key", "DYNAMO_SORT_KEY=createdAt bun run export"],
    ["a public key", "STRIPE_PUBLIC_KEY=pk_test_abc123 bun run dev"],
    ["a routing key", "ROUTING_KEY=logs.info ./consume.sh"],
    ["a lowercase idempotency key", "idempotency_key=order-42 ./retry.sh"],
    ["an auth switch", "DISABLE_AUTH=true bun run dev"],
    ["a lowercase auth switch", "require_auth=false ./serve.sh"],
    ["a token switch", "SKIP_TOKEN_CHECK=1 bun test"],
    ["a long partition key name", "PARTITION_KEY=tenant_id_and_created_at bun run migrate"],
    ["a quoted switch", 'DISABLE_AUTH="true" bun run dev'],
  ];
const T1621_cleanText: [string, string][] = [
    ["a Python auth switch", "requires_auth = True"],
    ["a Python default of None", "def lookup(items, group_key=None):"],
    ["a keyword switch", "client = Client(use_auth=False, retries=3)"],
    ["a YAML switch with a comment", "password: No  # disabled"],
    ["a JSON null", '{"password": null, "user": "ana"}'],
  ];

const T1923_flagged: [string, string][] = [
    ["a YAML list item", "users:\n  - password: hunter2"],
    ["a YAML flow map", "db: {user: ana, password: hunter2}"],
    ["a flow map's first key", "{token: abc123def456}"],
    ["a typed field with a default", 'password: str = "hunter2"'],
    ["a short redis key", "REDIS_KEY=hunter2 ./cache.sh"],
    ["a short hash key", "HASH_KEY=mysecret ./sign.sh"],
    ["a long random S3 key", `S3_KEY=${RANDOM} ./upload.sh`],
  ];
const T1923_clean: [string, string][] = [
    ["an S3 object path", 's3_key = "uploads/avatar.png"'],
    ["an object key from an f-string", 'object_key = f"users/{uid}/avatar.png"'],
    ["a TS type", "type Login = { user: string; password: string }"],
    ["a TS interface line", "  password: string;"],
    ["a Python signature", "def login(user: str, password: str) -> bool:"],
    ["a TS arrow signature", "const login = (user: string, password: string | null) => user"],
  ];

const LATER = 1_900_000_000_000;
const fromTests: string[] = [SECRET, NOT_SECRET, T1621_flagged, T1621_flaggedCommands, T1621_flaggedText, T1621_clean, T1621_cleanText, T1923_flagged, T1923_clean].flatMap((xs) => xs.map(([, said]) => said));
fromTests.push(
  `git revert ${SHA40}`,
  `cast balance 0x${SHA40}`,
  `echo ${SHA40}0`,
  `git lfs pointer --oid sha256:${HEX64}`,
  `sha256sum -c <<< "${HEX64}  a.tgz"`,
  `echo ${RANDOM}`,
  `echo ${LETTERS}`,
  "ls /Users/ana/Library/Application-Support/Kiwi/Profiles/Default2/Cache",
  "bun run very-long-script-name-for-the-nightly-build-2026",
  join("echo ", "Zx8Q", LETTERS.slice(0, 26), "/HfJ1", LETTERS.slice(10, 36), "= | base64 -d"),
  join("echo /Zx8Q", LETTERS.slice(0, 26), "/HfJ1", LETTERS.slice(10, 36), "= | base64 -d"),
  "cd /var/folders/2r/3954x2p578v2jdp4vkj8yytc0000gn/T/kiwi-permission-relay-Xq3Zr9 && ls",
  "cp /var/folders/2r/3954x2p578v2jdp4vkj8yytc0000gn/T/kiwi-permission-relay-Xq3Zr9/a.txt /private/tmp/claude-501/-Users-jow-www-channels/e56f7b60-e1ce-4045-9b46-521838197e78/scratchpad/kiwi-cache-backup/",
);

// ---- real-looking tokens, and near misses ----
const tokens = (): string[] => [
  "ghp_" + chars(ALNUM, 36),
  "gho_" + chars(ALNUM, 36),
  "ghs_" + chars(ALNUM, 16),
  "ghr_" + chars(ALNUM, 15),
  "ghx_" + chars(ALNUM, 36),
  "github_pat_" + chars(ALNUM, 22) + "_" + chars(ALNUM, 59),
  "github_pat_" + chars(ALNUM, 15),
  "sk-proj-" + chars(URLSAFE, 48),
  "sk-ant-api03-" + chars(URLSAFE, 93) + "AA",
  "sk-ant-admin01-" + chars(URLSAFE, 40),
  "sk-" + chars(ALNUM, 19),
  "sk-" + chars(ALNUM, 20),
  "task-" + chars(ALNUM, 24),
  "sk_live_" + chars(ALNUM, 24),
  "rk_test_" + chars(ALNUM, 9),
  "pk_live_" + chars(ALNUM, 24),
  "whsec_" + chars(ALNUM, 32),
  "xoxb-" + chars("0123456789", 12) + "-" + chars(ALNUM, 24),
  "xoxp-1234567",
  "xoxe-" + chars(ALNUM, 20),
  "AKIA" + chars(UPPER_DIGITS, 16),
  "ASIA" + chars(UPPER_DIGITS, 16),
  "AKIA" + chars(UPPER_DIGITS, 15),
  "AKIA" + chars(UPPER_DIGITS, 17),
  "akia" + chars(UPPER_DIGITS, 16),
  "AIza" + chars(URLSAFE, 35),
  "AIza" + chars(URLSAFE, 34),
  "glpat-" + chars(URLSAFE, 20),
  "npm_" + chars(ALNUM, 36),
  "hf_" + chars(ALNUM, 34),
  "pypi-AgEIcHlwaS5vcmc" + chars(URLSAFE, 60),
  "ya29." + chars(URLSAFE, 60),
  chars("0123456789", 10) + ":" + "AA" + chars(URLSAFE, 33),
  chars("0123456789", 13) + ":" + chars(URLSAFE, 35),
  "eyJ" + chars(URLSAFE, 30) + "." + "eyJ" + chars(URLSAFE, 40) + "." + chars(URLSAFE, 43),
  "eyJhbGci.e30.",
  "xeyJ" + chars(URLSAFE, 30) + "." + chars(URLSAFE, 20) + "." + chars(URLSAFE, 20),
  "-----BEGIN RSA PRIVATE KEY-----\n" + chars(B64, 64) + "\n-----END RSA PRIVATE KEY-----",
  "-----BEGIN EC PRIVATE KEY-----",
  "-----BEGIN ENCRYPTED PRIVATE KEY-----",
  "-----BEGIN PUBLIC KEY-----\n" + chars(B64, 64),
  "-----begin private key-----",
  "https://hooks.slack.com/services/T" + chars(UPPER_DIGITS, 8) + "/B" + chars(UPPER_DIGITS, 8) + "/" + chars(ALNUM, 24),
  "HTTPS://HOOKS.SLACK.COM/WORKFLOWS/x",
  "https://discordapp.com/api/webhooks/" + chars("0123456789", 18) + "/" + chars(URLSAFE, 68),
  chars(HEXCH, 32),
  chars(HEXCH, 40),
  chars(HEXCH, 41),
  chars(HEXCH, 64),
  "0x" + chars(HEXCH, 64),
  chars(B64, 40),
  chars(B64, 39),
  chars(B64, 88) + "==",
  chars(URLSAFE, 43),
  chars("abcdefghijklmnopqrstuvwxyz", 44),
  chars("abcdefghijklmnopqrstuvwxyz0123456789", 44),
];
const wrapped = (t: string): string[] => [
  t,
  `export API_TOKEN=${t}`,
  `echo ${t} | pbcopy`,
  `curl -H "Authorization: Bearer ${t}" https://api.example.com`,
  `{"token": "${t}"}`,
  `token: ${t}`,
  `const key = '${t}';`,
  `git clone https://x:${t}@github.com/a/b.git`,
];
const tokenCorpus: string[] = [];
for (let round = 0; round < 3; round++) for (const t of tokens()) tokenCorpus.push(...(round === 0 ? wrapped(t) : [t, pick(wrapped(t))]));

// Lines of the kinds the rules look at, secret and not.
const handWritten: string[] = [
  "DATABASE_URL=postgres://app:s3cret@db.internal:5432/app",
  "DATABASE_URL=postgres://localhost/app",
  "REDIS_URL=redis://:p4ss@cache:6379/0",
  "AMQP_URL=amqp://guest:guest@rabbit//",
  "ftp://anonymous:me@ftp.example.com/pub",
  "mongodb+srv://user:pw@cluster0.mongodb.net/db",
  "https://user@example.com/",
  "https://@example.com/",
  "https://:@example.com/",
  "see https://example.com/a@b",
  "mailto:ana@example.com",
  "ssh git@github.com",
  "STRIPE_SECRET_KEY=sk_test_51H",
  "NEXT_PUBLIC_API_URL=https://api.example.com",
  "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  "AWS_SECRET_ACCESS_KEY=",
  "AWS_SECRET_ACCESS_KEY=\"\"",
  "PASSWORD=",
  "PASSWORD==",
  "PASSWORD==x",
  "password == 'x'",
  "if (password === input) return",
  "token=true",
  "token=TRUE",
  "token=True",
  "token=tRUE",
  "token='false'",
  "token=\"null\"",
  "token=nil;",
  "token=None)",
  "token=1",
  "token=10",
  "token=0,",
  "token: yes # really",
  "token: yes#really",
  "token: off\n",
  "token: off, x",
  "token: string,",
  "token: str|None",
  "token: bool = False",
  "token: int\n",
  "tokens=abc",
  "tokenizer=bpe",
  "my_token=abc",
  "x_pass=abc",
  "xpass=abc",
  "pass=abc",
  "PASS=abc",
  "passes=3",
  "compass=north",
  "bypass=1",
  "api-key: abc",
  "x-api-key:abc",
  "X-API-KEY : abc",
  "my-api-key: z",
  "Set-Cookie: sid=abc; HttpOnly",
  "cookie:",
  "cookie: ",
  "Authorization= x",
  "authorization",
  "unauthorization: x",
  "Bearer abc",
  "Bearer abcdefgh",
  "bearer abcdefgh",
  "bearer abcdefg1",
  "BEARER ABCDEFG1",
  "Basic dXNlcjpwYXNz",
  "Basic YWRtaW46aHVudGVyMg==",
  "Basic aaaaaaaaaaaa",
  "Basic AAAAAAAAAAAA",
  "Basic Abcdefghijkl",
  "Basic abcdefghijk",
  "--password hunter2",
  "--password -",
  "--password=",
  "--api_key=1",
  "--apikey x",
  "--API-KEY=x",
  "--token=$T",
  "--client-secret s",
  "--passwordfile f",
  "mysql -phunter2",
  "mysql --user=root -p",
  "mysqladmin -u root -psecret status",
  "mariadb-dump -p'x' db",
  "mysql_config -p",
  "sshpass -f file ssh x",
  "sshpass -e -p x ssh h",
  "sshpass -ex ssh h",
  "podman login -p x quay.io",
  "docker login -p",
  "redis-cli -a",
  "redis-cli -a x",
  "redis-cli --pass x",
  "curl -u x:y",
  "curl -u 1000:1000",
  "curl -u '1000:1000'",
  "curl --user=a:b",
  "curl --user a: b",
  "ssh -u :x",
  "echo hi > .env",
  "echo hi >> .env.production",
  "echo hi > .envrc",
  "echo hi > .env.local.bak",
  "echo hi > env.txt",
  "echo hi > ./config/.env",
  "echo hi | tee -a .env",
  "echo hi | tee .env.example",
  "echo hi >.env;",
  "echo hi >'.env'",
  "echo x >> a.env)",
  "echo x > .env-file",
  "https://x.com/?key=1",
  "https://x.com/?KEY=1",
  "https://x.com/?code=abc",
  "https://x.com/?code=abcdefghijklmnopqrst",
  "https://x.com/?code=1",
  "https://x.com/?access_key=abc",
  "https://x.com/?accesskey=a1",
  "https://x.com/?keys=1",
  "https://x.com/?monkey=1",
  "https://x.com/?sig=",
  "https://x.com/?x-goog-signature=a",
  "gh secret set X -b v",
  "gh secret set X --body=v",
  "gh secret set X < file",
  "openssl enc -k x",
  "openssl enc -pass pass:x",
  "openssl enc -pass env:X",
  "openssl enc -passin pass:x",
  "printf 'pw\\n' | sudo -S ls",
  "echo pw | sudo -k -S ls",
  "echo pw | sudo -u root -g wheel -S ls",
  "echo pw | sudo -Sv",
  "echo pw | sudo -s",
  "sudo --stdin ls <<< pw",
  "sudo -S ls <<<pw",
  "sudo -S ls <<< \"$P\"",
  "sudo -Sk ls <<< x",
  "kubectl create secret generic a --from-literal=k=v",
  "kubectl create secret tls a --cert=c --key=k",
  "kubectl create configmap a --from-literal=k=v",
  "kubectl create secret generic a --from-file=k",
  "kubectl secret | x --from-literal=k",
  "API_KEY=${API_KEY}",
  "API_KEY=$API_KEY",
  "API_KEY=\"$API_KEY\"",
  "SORT_KEY=x",
  "XSORT_KEY=x",
  "X_SORT_KEY=x",
  "sort_key=x",
  "my_sort_key=x",
  "mysort_key=x",
  "S3_KEY=a",
  "S3_KEY=" + "a1".repeat(10),
  "OBJECT_KEY=" + "Ab1".repeat(7),
  "object_key=uploads/a/b/c/d/e/f/g/h.png",
  "PRIMARY_KEY=id",
  "PRIMARY_KEY=0123456789abcdef0123",
  "primary_key = 'abcdefghij0123456789'",
  "FOREIGN_KEY=x",
  "AUTH=x",
  "auth=x",
  "my_auth=x",
  "MY_AUTH=x",
  "MY_CREDENTIAL=x",
  "my_credentials=x",
  "CREDENTIALS=",
  "KEY=value",
  "KEY==value",
  "KEY = value",
  "monkey=1",
  "turnkey=1",
  "_KEY=x",
  "a_KEY=x",
  "password=$(cat pw)",
  "password=`cat pw`",
  "password: ${{ secrets.PW }}",
  "password: \"${PW}\"",
  "password: '%s'",
  "  - password: x",
  "\t- token: x",
  "- token: x",
  "{token: x}",
  "{a: 1, token: x}",
  "[token: x]",
  "\"Token\": \"x\"",
  "'secret' : 'x'",
  "\"secret\":\"true\"",
  "\"secret\":true",
  "\"api_key\": 12345",
  "\"private_key\": \"-----\"",
  "\"database_url\": \"x\"",
  "\"databaseurl\": \"x\"",
  "passphrase = no",
  "passphrase = no one",
  "passphrase = no, one",
  "passphrase = no)x",
  "passphrase = no# x",
  "passphrase = no #x",
  "passphrase = none\nnext",
  "secret = None",
  "secret = None # todo",
  "secret = nil}",
  "secret = nil}x",
  "secret = nil]\"",
  "secret = nil].",
  "x = {secret: false}",
  "x = {secret: false, y}",
  "x = {secret: falsey}",
  "if [ $SECRET = x ]",
  "test $PASSWORD = $OTHER",
  "a" + "b".repeat(5000),
  "token=" + "x".repeat(3000),
  "x ".repeat(1500) + "PASSWORD=hunter2",
  "PASSWORD=hunter2 " + "y".repeat(3000),
  ("echo " + "a".repeat(39) + " ").repeat(40),
  "-a ".repeat(600) + "sudo -S",
  "echo x | sudo" + " -a".repeat(600) + " -S ls",
  "echo x | sudo" + " -u r".repeat(300) + " ls",
  "kubectl " + "x".repeat(3000) + " secret --from-literal=a",
  "",
  " ",
  "\n",
  "#",
];

// ---- mutations that stress JavaScript's regex semantics ----
const LOOKALIKES: Record<string, string[]> = {
  s: ["\u017f", "\u0455", "\uff53"],
  k: ["\u212a", "\u03ba"],
  K: ["\u212a"],
  i: ["\u0131", "\u0456"],
  a: ["\u0430", "\u00e0"],
  e: ["\u0435", "\u00e9"],
  o: ["\u043e", "\u00f6"],
  p: ["\u0440"],
  "0": ["\u0660", "\uff10"],
  "1": ["\u0661", "\u00b9"],
  _: ["\uff3f"],
  "-": ["\u2010", "\u2212"],
};
const SPACES = ["\u00a0", "\u3000", "\ufeff", "\u2028", "\u2029", "\u0085", "\u180e", "\u200b", "\u205f", "\u000b", "\u000c", "\r", "\t", "\u1680", "\u2007"];
const ASTRAL = ["\u{1F600}", "\u{1D400}", "\u{20000}", "\u{1F511}"];
const WORDY = ["\u00e9", "\u00df", "\u0394", "\u4e2d", "\u0661"];

function mutate(s: string): string[] {
  const cps = Array.from(s);
  if (!cps.length) return [];
  const out: string[] = [];
  const at = () => Math.floor(rand() * (cps.length + 1));
  // Swap a letter for a look-alike (or every one of a kind).
  const lettered = cps.map((c, i) => [c, i] as const).filter(([c]) => LOOKALIKES[c]);
  if (lettered.length) {
    const [c, i] = pick(lettered);
    const x = [...cps];
    x[i] = pick(LOOKALIKES[c]!);
    out.push(x.join(""));
    out.push(cps.map((y) => (y === c ? pick(LOOKALIKES[c]!) : y)).join(""));
  }
  // Swap a space for another space-like character.
  const spaced = cps.map((c, i) => [c, i] as const).filter(([c]) => c === " ");
  if (spaced.length) {
    const sp = pick(SPACES);
    const x = [...cps];
    x[pick(spaced)[1]] = sp;
    out.push(x.join(""));
    out.push(cps.map((y) => (y === " " ? sp : y)).join(""));
  }
  // An astral or non-ASCII word character next to something.
  for (const set of [ASTRAL, WORDY]) {
    const x = [...cps];
    x.splice(at(), 0, pick(set));
    out.push(x.join(""));
  }
  out.push(pick(ASTRAL) + s, s + pick(ASTRAL), pick(WORDY) + s);
  // Case.
  out.push(s.toUpperCase(), s.toLowerCase());
  // Cut short, or a character dropped.
  out.push(cps.slice(0, Math.max(1, cps.length - 1)).join(""));
  const d = Math.floor(rand() * cps.length);
  out.push([...cps.slice(0, d), ...cps.slice(d + 1)].join(""));
  // Glued to a word, or padded to a long string.
  out.push("x" + s, s + "x", "_" + s, "-" + s, "." + s);
  if (rand() < 0.15) out.push("lorem ipsum ".repeat(150) + s + " dolor".repeat(100));
  // Lines around it.
  out.push("first\n" + s + "\nlast", "a\r\n" + s);
  return out.filter((x) => x.isWellFormed());
}

const seeds = [...new Set([...fromTests, ...tokenCorpus, ...handWritten])];
const corpus = [...new Set([...seeds, ...seeds.flatMap(mutate)])].filter((s) => s.isWellFormed());

// ---- looksSecret ----
const looks = corpus.map((said) => [said, looksSecret(said, true), looksSecret(said)]);

// ---- revealsSecret over shown objects, each field in turn ----
const reveals: unknown[] = [];
const base = (over: Partial<PermissionShown>): PermissionShown => ({ tool: "Bash", canAllow: true, cwd: CWD, nonce: NONCE, expiresAt: LATER, ...over });
for (const [i, said] of corpus.entries()) {
  if (i % 3 !== 0) continue;
  const fields: Partial<PermissionShown>[] = [
    { command: said },
    { command: "ls", description: said },
    { tool: "Write", paths: ["/x/a.ts"], content: said },
    { tool: "Edit", paths: ["/x/a.ts"], content: "x", replaced: said },
    { tool: "WebFetch", url: said },
    { tool: said },
    { cwd: said },
    { tool: "Write", paths: ["/x/a.ts", said], content: "" },
    { tool: "mcp__a__b", mcp: { server: said, tool: "b", args: [], values: [] } },
    { tool: "mcp__a__b", mcp: { server: "a", tool: said, args: [], values: [] } },
    { tool: "mcp__a__b", mcp: { server: "a", tool: "b", args: [said], values: ['"x"'] } },
    { tool: "mcp__a__b", mcp: { server: "a", tool: "b", args: ["v"], values: [JSON.stringify(said)] } },
    { tool: "mcp__a__b", mcp: { server: "a", tool: "b", args: ["v"] } },
  ];
  const f = fields[(i / 3) % fields.length]!;
  const p = base(f);
  reveals.push([p, revealsSecret(p)]);
}

// ---- permissionShown over hook inputs ----
type Hook = { raw: string; nonce?: string; expiresAt?: number };
const hooks: Hook[] = [];
const hook = (x: unknown, nonce?: string, expiresAt?: number) => hooks.push({ raw: JSON.stringify(x), nonce, expiresAt });
const call = (tool_name: unknown, tool_input: unknown, more: Record<string, unknown> = {}) => hook({ tool_name, tool_input, cwd: CWD, ...more });
const raw = (text: string) => hooks.push({ raw: text });

// Bash: every corpus string as a command, under a few descriptions and flags.
const descriptions = [undefined, "Run the tests", "", "   ", "\u3000", 5, null, "d".repeat(500), "d".repeat(501), "Show the token", "Bearer " + LETTERS.slice(0, 20)];
const flags = [undefined, true, false, "yes", null, 0];
for (const [i, command] of corpus.entries()) {
  if (i % 2 === 1 && i % 7 !== 0) continue;
  const input: Record<string, unknown> = { command };
  if (i % 3 === 0) input.description = pick(descriptions);
  if (i % 5 === 0) input.dangerouslyDisableSandbox = pick(flags);
  if (i % 4 === 0) input.run_in_background = pick(flags);
  if (i % 9 === 0) input.timeout = 60_000;
  call("Bash", input);
}
for (const command of [
  "cat <<'EOF' > notes.md\nhello\nEOF",
  "cat <<EOF | kubectl apply -f -\napiVersion: v1\nkind: Secret\nstringData:\n  password: hunter2\nEOF",
  "cat <<-\"END\"\n\tpassword: x\n\tEND",
  "cat <<\\EOF\ntoken: abc\nEOF",
  "cat <<EOF\ntoken: abc",
  "python3 - <<'PY'\nimport os\nprint(os.environ['HOME'])\nPY",
  "NODE_ENV=production PORT=3000 bun run start | tee log.txt",
  "FOO=1 BAR=2 env | grep -i path",
  "ps aux | grep node | awk '{print $2}' | xargs kill",
  "find . -name '*.ts' -print0 | xargs -0 grep -l 'secret'",
  "git log --oneline | head -20 && git status",
  "echo 'a \"b\" c' | sed \"s/'//g\"",
  "x=$(echo 'token: abc')",
  "echo \"unterminated",
  "echo 'unterminated",
  "ls\u2028rm -rf /",
  "ls \u202e",
  "ls\u0000",
  "ls\r\nrm",
  "ls\tx",
  "echo " + "x".repeat(1_995),
  "echo " + "x".repeat(1_996),
  "echo " + "\u{1F600}".repeat(997),
  "echo " + "\u{1F600}".repeat(998),
  "",
  "   ",
]) {
  call("Bash", { command });
  call("Bash", { command, description: "Run it" });
}
call("Bash", { command: "bun run build", dangerouslyDisableSandbox: true, run_in_background: true });
call("Bash", { command: "bun run build", dangerouslyDisableSandbox: false, run_in_background: false });
call("Bash", { command: 5 });
call("Bash", { command: null });
call("Bash", {});
call("Bash", null);
call("Bash", ["ls"]);
call("Bash", "ls");
call("Bash", { command: "ls" }, { mcp_server: "fs" });
call("Bash", { command: "ls" }, { mcp_server: null });
call("Bash", { command: "ls" }, { cwd: 7 });
call("Bash", { command: "ls" }, { cwd: "" });
call("Bash", { command: "ls" }, { cwd: "/" + "p".repeat(1_023) });
call("Bash", { command: "ls" }, { cwd: "/" + "p".repeat(1_024) });
call("Bash", { command: "ls" }, { cwd: "/tmp/" + ghp });
call("Bash", { command: "ls" }, { cwd: "/tmp/" + RANDOM + RANDOM });
call("Bash", { command: "ls" }, { cwd: "/srv/PASSWORD=x" });
call("Bash", { command: "ls" }, { cwd: "/x\u202e" });
call("Bash", { command: "ls" }, { cwd: "/x\n" });
hook({ tool_name: "Bash", tool_input: { command: "ls" } });
hook({ tool_input: { command: "ls" }, cwd: CWD });
hook({ tool_name: 42, tool_input: { command: "ls" }, cwd: CWD });
hook({ tool_name: "", tool_input: { command: "ls" }, cwd: CWD });
hook({ tool_name: "Bash\u200b", tool_input: { command: "ls" }, cwd: CWD });
hook(null);
hook("Bash");
hook(5);
hook([{ tool_name: "Bash", tool_input: { command: "ls" }, cwd: CWD }]);
for (const nonce of ["short", "n0nce_Abc-123", "has space here", "x".repeat(64), "x".repeat(65), "ünïcode_nonce", "12345678"]) hook({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: CWD }, nonce);
for (const at of [0, -1, 8.64e15, -8.64e15, 8.64e15 + 1, 9e15, Number.MAX_SAFE_INTEGER]) hook({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: CWD }, undefined, at);

// Edits.
const longDiff = (n: number) => Array.from({ length: n }, (_, i) => `  const value${i} = compute(${i}, "${chars(ALNUM, 8)}");`).join("\n");
const paths = ["/Users/ana/code/kiwi/src/a.ts", "/x/.env", "/x/.env.local", "/x/prod.env", "/x/env", "/x/.envrc", "/x/.env/notes.md", "C:\\code\\.env", "C:\\code\\app.env.bak", "/x/a.environment", "relative/a.ts", "", "/" + "p".repeat(1_023), "/" + "p".repeat(1_024), `/tmp/${ghp}.txt`, "/x/\u202e.ts", "/x/\u00e9t\u00e9.ts", "/x/\u{1F600}.ts", "/srv/password=x/a.ts"];
const texts = ["const a = 2;", "", "export {};\n", longDiff(20), longDiff(80), longDiff(200), "a".repeat(4_000), "a".repeat(4_001), "\u{1F600}".repeat(2_000), "\u{1F600}".repeat(2_001), "a\r\nb", "a\u000bb", "a\u0000", "x\u202e", "tab\there", `export const key = "${ghp}";`, "password: hunter2\n", 'const url = "postgres://app:pw@db/app";', "# Notes\n\n- one\n- two\n"];
for (const [i, path] of paths.entries()) {
  for (const [j, text] of texts.entries()) {
    if ((i + j) % 3 !== 0 && i > 1) continue;
    const old = texts[(j + 3) % texts.length]!;
    call("Write", { file_path: path, content: text });
    call("Edit", { file_path: path, old_string: old, new_string: text, ...(j % 4 === 0 ? { replace_all: j % 8 === 0 } : {}) });
    if (j % 2 === 0) call("NotebookEdit", { notebook_path: path.replace(/\.ts$/, ".ipynb"), new_source: text, cell_id: "c1" });
  }
}
for (const [i, n] of [0, 1, 2, 5, 12].entries()) {
  const edits = Array.from({ length: n }, (_, k) => ({ old_string: texts[(k + i) % texts.length], new_string: texts[(k * 3 + i) % texts.length], ...(k === 1 ? { replace_all: true } : {}) }));
  call("MultiEdit", { file_path: "/x/c.ts", edits });
  call("MultiEdit", { file_path: "/x/c.ts", edits: edits.map(({ old_string, ...e }) => e) });
}
call("Edit", { file_path: "/x/a.ts", old_string: "if (!ok) throw err;", new_string: "" });
call("Edit", { file_path: "/x/a.ts", old_string: "foo", new_string: "bar", replace_all: true });
call("Edit", { file_path: "/x/a.ts", old_string: "x", new_string: "y", replace_all: "yes" });
call("Edit", { file_path: "/x/a.ts", old_string: "x", new_string: "y", replace_all: null });
call("Edit", { file_path: "/x/a.ts", old_string: 5, new_string: "y" });
call("Edit", { file_path: "/x/a.ts", new_string: "y" });
call("Edit", { file_path: "/x/a.ts", old_string: "x" });
call("Edit", { file_path: 5, new_string: "x" });
call("Edit", { new_string: "x" });
call("Edit", { file_path: "/a", notebook_path: "/b", old_string: "a", new_string: "b" });
call("Edit", { file_path: "/a", notebook_path: 5, old_string: "a", new_string: "b" });
call("Write", { file_path: "/a", content: 5 });
call("Write", { file_path: "/a", content: null });
call("Write", { file_path: "/a" });
call("NotebookEdit", { notebook_path: "/x/n.ipynb", edit_mode: "delete", cell_id: "c1" });
call("NotebookEdit", { notebook_path: "/x/n.ipynb", new_source: ["a"] });
call("MultiEdit", { file_path: "/a", edits: "x" });
call("MultiEdit", { file_path: "/a", edits: [] });
call("MultiEdit", { file_path: "/a" });
call("MultiEdit", { file_path: "/a", edits: [null] });
call("MultiEdit", { file_path: "/a", edits: [{ old_string: "a", new_string: 1 }] });
call("MultiEdit", { file_path: "/a", edits: [{ old_string: "a", new_string: "b", replace_all: 1 }] });
call("MultiEdit", { file_path: "/a", edits: [{ old_string: "a", new_string: "b" }, ["x"]] });
call("MultiEdit", { file_path: "/a", edits: { 0: { old_string: "a", new_string: "b" } } });
call("Edit", { file_path: "/a", old_string: "a", new_string: "b" }, { mcp_server: "x" });
call("Write", { file_path: Array(21).fill("/a"), content: "x" });

// WebFetch.
const urls = [
  "https://docs.example.com/guide/start?page=2#install",
  "https://api.example.com/v1?token=abc123",
  "https://api.example.com/v1?key=abc123",
  "file:///etc/passwd",
  "ftp://example.com/x",
  "javascript:alert(1)",
  "data:text/plain,hi",
  "mailto:a@b.c",
  "//example.com/x",
  "/relative/path",
  "example.com",
  "",
  "https://",
  "http://",
  "https:example.com/x",
  "https:/example.com/x",
  "https:\\\\example.com\\a\\b",
  "HTTPS://EXAMPLE.COM/A/B",
  "  https://example.com/ \n",
  "https://exa\tmple.com/p\na\rth",
  "https://example.com:443/",
  "http://example.com:80/",
  "https://example.com:80/",
  "https://example.com:0443/",
  "https://example.com:65536/",
  "https://example.com:/x",
  "https://example.com:x/",
  "https://u:p@example.com/x",
  "https://u@example.com/x",
  "https://@example.com/x",
  "https://:@example.com/x",
  "https://a@b@example.com/x",
  "https://example.com/a@b",
  "https://example.com/?q=a@b",
  "http://127.0.0.1:8080/",
  "http://0x7f.0.0.1/",
  "http://0177.0.0.1/",
  "http://2130706433/",
  "http://127.1/",
  "http://1.2.3.4.5/",
  "http://256.0.0.1/",
  "http://1.2.3.256/",
  "http://1.2.65536/",
  "http://0x100000000/",
  "http://4294967295/",
  "http://4294967296/",
  "http://09.1.1.1/",
  "http://foo.09/",
  "http://foo.0x/",
  "http://foo.0x1g/",
  "http://1.2.3.4./",
  "http://example.com./",
  "http://a..b/",
  "http://[::1]/",
  "http://[::1]:8080/x",
  "http://[2001:db8:0:0:1:0:0:1]/",
  "http://[2001:0DB8::0001]/",
  "http://[0:0:0:0:0:0:0:0]/",
  "http://[1:0:0:2:0:0:0:3]/",
  "http://[::ffff:192.168.1.1]/",
  "http://[::1.2.3]/",
  "http://[::1/",
  "http://[1:2:3:4:5:6:7:8:9]/",
  "http://[1::2::3]/",
  "http://[g::1]/",
  "http://exa mple.com/",
  "http://exa%20mple.com/",
  "http://exa%2Emple.com/",
  "http://EXA%4Dple.com/",
  "http://exa%zzmple.com/",
  "http://exa<mple.com/",
  "http://exa^mple.com/",
  "http://exa|mple.com/",
  "http://exa_mple.com/",
  "http://exa*mple.com/",
  "http://xn--nxasmq6b.com/",
  "http://XN--NXASMQ6B.com/",
  "http://münchen.de/",
  "http://m%C3%BCnchen.de/",
  "http://\u0435xample.com/",
  "http://example\u3002com/",
  "http://ex\u00adample.com/",
  "https://example.com/a/./b/../c",
  "https://example.com/a/%2e/b/%2E%2e/c",
  "https://example.com/../../x",
  "https://example.com/a/..",
  "https://example.com/a/.",
  "https://example.com/a b/c d?e f#g h",
  "https://example.com/\"<>`{}^|'?\"<>`{}^|'#\"<>`{}^|'",
  "https://example.com/caf\u00e9?caf\u00e9#caf\u00e9",
  "https://example.com/\u{1F600}?\u{1F600}#\u{1F600}",
  "https://example.com/%41%zz%",
  "https://example.com/?a=1&b=2#",
  "https://example.com?",
  "https://example.com#",
  "https://example.com/#a#b",
  "https://example.com/?a#b?c",
  "https://example.com\\a?b\\c#d\\e",
  "https://example.com/" + "a".repeat(2_000),
  "https://x.dev/" + "a".repeat(2_048),
  "https://x.dev/" + "a".repeat(2_034),
  "https://x.dev/" + "\u00e9".repeat(400),
  `https://api.example.com/${ghp}`,
  "https://example.com/" + RANDOM,
  "https://example.com/?code=4/0AX4XfWhq",
  "https://hooks.slack.com/services/T0/B0/x",
  "https://example.com/\u202e",
  "https://example.com/\u0000",
  "https://ex\u0000ample.com/",
  "\u0001https://example.com/\u001f",
];
for (const url of urls) {
  call("WebFetch", { url, prompt: "summarize it" });
}
call("WebFetch", { url: 5 });
call("WebFetch", { url: null });
call("WebFetch", {});
call("WebFetch", { url: "https://x.dev/" }, { mcp_server: "x" });

// MCP tools.
const mcpTools = ["mcp__claude_ai_Claude_Docs__batch", "mcp__my-server__run", "mcp__a__b", "mcp__a__b__c", "mcp____x", "mcp__a__", "mcp__a___b", "mcp___a__b", "mcp__", "mcp__x", "mcp__a__b\nc", "mcp__\u00e9t\u00e9__lire", "mcp__\u{1F600}__go", "mcp__a b__c", "mcp__fs__write", "mcp__" + "s".repeat(190) + "__t", "mcp__gh__" + ghp];
const servers: unknown[] = [undefined, "my-server", "claude.ai Claude Docs", "a", "a b", "\u00e9t\u00e9", "\u{1F600}", "fs", "", 7, null, "x".repeat(201), "a__b", "srv\u202e"];
const argSets: unknown[] = [
  { job: "nightly" },
  { container: { kind: "project", id: "p1" }, batch: [] },
  {},
  { c: 1 },
  { n: 0.1, m: 1e21, k: 1.5e-7, j: -0, i: 123456789012345680000, h: 2 ** 53 + 1, g: -1e-7, f: 1e-6, e: 5e-324, d: 1.7976931348623157e308 },
  { s: "line\nbreak\ttab\u0001ctrl\u007fdel\u2028ls\"quote\\slash" },
  { u: "\u00e9\u{1F600}\u4e2d" },
  { z: "\u202e" },
  { z: "\u0085" },
  { nested: { b: 1, a: [1, { y: null, x: true }] } },
  { path: "/x", body: "a".repeat(2_000) },
  { body: "a".repeat(1_990) },
  { body: "a".repeat(1_995) },
  Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i])),
  Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i])),
  { ["k".repeat(100)]: 1 },
  { ["k".repeat(101)]: 1 },
  { "": 1 },
  { "a\nb": 1 },
  { auth: ghp },
  { query: "select * from users where password = 'x'" },
  { url: "https://u:p@example.com" },
];
for (const [i, tool] of mcpTools.entries()) {
  for (const [j, server] of servers.entries()) {
    if ((i + j) % 2 === 1 && i > 3) continue;
    const args = argSets[(i * 5 + j) % argSets.length];
    call(tool, args, server === undefined ? {} : { mcp_server: server });
  }
}
for (const args of argSets) call("mcp__a__b", args);
call("mcp__a__b", null);
call("mcp__a__b", [1]);
call("mcp__a__b", { c: 1 }, { mcp_server: 7 });
// Keys JSON.parse orders as array indices go first, ascending.
for (const text of [
  '{"tool_name":"mcp__a__b","tool_input":{"b":1,"10":2,"2":3,"a":4},"cwd":"/w"}',
  '{"tool_name":"mcp__a__b","tool_input":{"01":1,"1":2,"-1":3,"1.5":4,"4294967294":5,"4294967295":6,"0":7},"cwd":"/w"}',
  '{"tool_name":"mcp__a__b","tool_input":{"x":{"b":1,"3":2,"1":{"z":0,"0":1}}},"cwd":"/w"}',
  '{"tool_name":"mcp__a__b","tool_input":{"a":1,"a":2},"cwd":"/w"}',
  '{"tool_name":"mcp__a__b","tool_input":{"a":1,"b":2,"a":3},"cwd":"/w"}',
  '{"tool_name":"mcp__a__b","tool_input":{"big":12345678901234567890,"neg":-9007199254740993,"exp":1E3,"frac":1.10,"tiny":1e-7,"z":-0.0},"cwd":"/w"}',
  '{"tool_name":"Bash","tool_input":{"command":"ls","command":"cat pw"},"cwd":"/w"}',
  '{"tool_name":"Bash","tool_input":{"command":"ls"},"cwd":"/w","tool_name":"WebFetch"}',
  '{"cwd":"/w","tool_input":{"url":"https://x.dev/"},"tool_name":"WebFetch"}',
]) raw(text);

// Tools with no view.
for (const tool of ["ExitPlanMode", "AskUserQuestion", "WebSearch", "Read", "Task", "TodoWrite", "Glob", "bash", "BASH", "webfetch", "Mcp__a__b", " mcp__a__b"]) call(tool, { plan: "x", query: "y", command: "ls", url: "https://x.dev/", file_path: "/a", content: "x" });

const shown = hooks.map((h) => {
  const nonce = h.nonce ?? NONCE;
  const expiresAt = h.expiresAt ?? LATER;
  const s = permissionShown(JSON.parse(h.raw), nonce, expiresAt);
  return { raw: h.raw, nonce, expiresAt, shown: s === null ? null : JSON.stringify(s) };
});

const out = { looks, reveals, shown };
const json = JSON.stringify(out);
await Bun.write(new URL("perm_n.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(json), { level: 9 }));
const yes = (xs: unknown[][], k: number) => xs.filter((x) => x[k]).length;
console.log(`looks ${looks.length} (shell ${yes(looks as unknown[][], 1)}, text ${yes(looks as unknown[][], 2)} flagged), reveals ${reveals.length} (${yes(reveals as unknown[][], 1)}), shown ${shown.length} (${shown.filter((s) => s.shown).length} shown), ${json.length} bytes`);
