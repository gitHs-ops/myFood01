// ── MySQL → PostgreSQL 데이터 이관 (1회성) ──────────────────────────
//
// 사용법 (server/ 폴더 또는 repo 루트에서):
//   1) .env 에 원본(MySQL)과 대상(PostgreSQL) 접속정보를 둘 다 넣는다
//        MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE   (Railway 변수명 MYSQLHOST 등도 인정)
//        DATABASE_URL=postgresql://user:pass@host:port/db                       (또는 PGHOST 등)
//   2) 점검만:   node migrate_mysql_to_pg.js --dry-run
//   3) 실제 이관: node migrate_mysql_to_pg.js            (대상 테이블이 비어 있어야 함)
//      대상에 이미 데이터가 있으면(예: 리허설 후 재실행) --truncate 를 붙인다 — 대상 테이블을 비우고 다시 넣는다.
//
// 동작
//   - 대상에 schema.js 스키마를 만든다(IF NOT EXISTS) — 서버 기동 initDB와 같은 정의
//   - 테이블별로 MySQL 원본 값을 "문자 그대로" 옮긴다 (dateStrings: DATETIME/DATE를 변환 없이 문자열로 읽음
//     → 저장된 벽시계 값이 그대로 유지돼 서버의 +9h 보정 로직과 계속 맞는다)
//   - 공통 컬럼만 옮기고, MySQL에만 있는 컬럼/테이블은 보고만 한다
//   - 전체를 PG 트랜잭션 하나로 실행 — 중간에 실패하면 대상은 이관 전 상태로 남는다
//   - identity 시퀀스를 MAX(id)+1로 맞추고, 테이블별 행 수를 원본과 대조한다
//
// 이관 중에는 서비스 쓰기를 멈춰야 한다(주문 접수 중지 등). 이관 뒤 생긴 MySQL 쓰기는 PG로 넘어오지 않는다.
require('dotenv').config();
const mysql = require('mysql2/promise');
const { pool: pgPoolWrap } = require('./db');
const { SCHEMA_SQLS, TABLES, IDENTITY_TABLES } = require('./schema');

const args     = new Set(process.argv.slice(2));
const DRY_RUN  = args.has('--dry-run');
const TRUNCATE = args.has('--truncate');
const BATCH    = 500;

const JSON_COLS = {   // PG에서 JSONB인 컬럼
  orders: ['items'],
  recommend_selection_log: ['conditions', 'picks'],
  ai_menu_bundles: ['items'],
};

function env(...keys) { for (const k of keys) if (process.env[k]) return process.env[k]; return undefined; }

function cleanValue(table, col, v, warn) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) v = v.toString('utf8');
  if ((JSON_COLS[table] || []).includes(col)) {
    if (typeof v === 'string') {
      if (v.trim() === '') return null;
      try { JSON.parse(v); } catch (e) { warn(`${table}.${col}: JSON 파싱 불가 값 → 문자열로 감싸 저장`); return JSON.stringify(v); }
      return v.replace(/\\u0000/g, '');
    }
    return JSON.stringify(v);
  }
  if (typeof v === 'string') {
    if (/^0000-00-00/.test(v)) { warn(`${table}.${col}: 0000-00-00 날짜 → NULL`); return null; }
    if (v.includes('\u0000')) { warn(`${table}.${col}: NUL 문자 제거`); v = v.replace(/\u0000/g, ''); }
  }
  return v;
}

async function main() {
  // MySQL 접속정보: Railway의 MYSQL_PUBLIC_URL 한 줄을 그대로 붙여넣어도 되고(우선), MYSQL_HOST 등 개별 값도 된다
  const myUrl = env('MYSQL_PUBLIC_URL', 'MYSQL_URL');
  const u = myUrl ? new URL(myUrl) : null;
  const myCfg = u ? {
    host: u.hostname, port: Number(u.port) || 3306,
    user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
  } : {
    host:     env('MYSQL_HOST', 'MYSQLHOST'),
    port:     Number(env('MYSQL_PORT', 'MYSQLPORT')) || 3306,
    user:     env('MYSQL_USER', 'MYSQLUSER'),
    password: env('MYSQL_PASSWORD', 'MYSQLPASSWORD'),
    database: env('MYSQL_DATABASE', 'MYSQLDATABASE'),
  };
  const pgUrl = process.env.DATABASE_URL || '';
  const pgHost = (() => { try { return new URL(pgUrl).host; } catch (e) { return process.env.PGHOST || '(미설정)'; } })();
  console.log(`원본 MySQL : ${myCfg.host}:${myCfg.port}/${myCfg.database}`);
  console.log(`대상 Postgres: ${pgHost}`);
  if (!myCfg.host) throw new Error('.env의 MYSQL_PUBLIC_URL이 비어 있습니다 — Railway MySQL 카드 → Variables → MYSQL_PUBLIC_URL 값을 붙여넣고 저장하세요');
  if (!pgUrl && !process.env.PGHOST) throw new Error('.env의 DATABASE_URL이 비어 있습니다 — Railway Postgres 카드 → Variables → DATABASE_PUBLIC_URL 값을 붙여넣고 저장하세요');
  if (/^(xxxx|yyyy)\./.test(myCfg.host) || /^(xxxx|yyyy)\./.test(pgHost)) {
    throw new Error('.env에 예시 주소(xxxx/yyyy)가 남아 있습니다 — Railway에서 복사한 실제 값으로 바꾸고 저장하세요');
  }
  const my = await mysql.createConnection({
    ...myCfg,
    charset:  'utf8mb4',
    dateStrings: true,          // DATE/DATETIME 을 변환 없이 원문 문자열로
    supportBigNumbers: true, bigNumberStrings: true,
  });
  const myDb = myCfg.database;
  const pg = await pgPoolWrap.pg.connect();

  const warnings = new Map();
  const warn = msg => warnings.set(msg, (warnings.get(msg) || 0) + 1);
  const report = [];

  try {
    // ── 원본 테이블/컬럼 조사 ──
    const [myTables] = await my.query(
      'SELECT table_name AS t FROM information_schema.tables WHERE table_schema=?', [myDb]);
    const mySet = new Set(myTables.map(r => r.t || r.T || r.TABLE_NAME));
    const extra = [...mySet].filter(t => !TABLES.includes(t));
    if (extra.length) console.log(`ℹ️  MySQL에만 있는 테이블(이관 대상 아님, 서버 코드가 사용하지 않음): ${extra.join(', ')}`);

    // ── 대상 스키마 ──
    // dry-run도 컬럼 대조를 위해 스키마를 만들되, 트랜잭션 안에서 만들고 끝에 ROLLBACK 한다(PG DDL은 트랜잭션 대상).
    await pg.query('BEGIN');
    for (const sql of SCHEMA_SQLS) await pg.query(sql);
    if (!DRY_RUN) {
      await pg.query('COMMIT');
      console.log('✅ PostgreSQL 스키마 준비 완료');
      await pg.query('BEGIN');
    }

    if (!DRY_RUN) {
      // 대상이 비어 있는지 확인 (실수로 운영 PG에 두 번 붓는 것 방지)
      const nonEmpty = [];
      for (const t of TABLES) {
        const r = await pg.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        if (r.rows[0].n > 0) nonEmpty.push(`${t}(${r.rows[0].n})`);
      }
      if (nonEmpty.length) {
        if (!TRUNCATE) throw new Error(`대상 PG에 이미 데이터가 있습니다: ${nonEmpty.join(', ')} — 다시 부으려면 --truncate`);
        await pg.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY`);
        console.log(`🧹 대상 테이블 비움: ${nonEmpty.join(', ')}`);
      }
    }

    for (const t of TABLES) {
      if (!mySet.has(t)) { report.push({ table: t, mysql: '-', pg: '-', note: 'MySQL에 없음(건너뜀)' }); continue; }

      const [myColsRows] = await my.query(
        'SELECT column_name AS c FROM information_schema.columns WHERE table_schema=? AND table_name=? ORDER BY ordinal_position',
        [myDb, t]);
      const myCols = myColsRows.map(r => r.c || r.C || r.COLUMN_NAME);
      const pgColsRes = await pg.query(
        'SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1', [t]);
      const pgCols = new Set(pgColsRes.rows.map(r => r.c));
      const cols = myCols.filter(c => pgCols.has(c));
      const dropped = myCols.filter(c => !pgCols.has(c));
      if (dropped.length) console.log(`⚠️  ${t}: PG 스키마에 없는 컬럼은 옮기지 않음 → ${dropped.join(', ')}`);

      const [[{ n: srcCount }]] = await my.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
      if (DRY_RUN) { report.push({ table: t, mysql: Number(srcCount), pg: '(dry-run)', note: dropped.length ? '컬럼 제외: ' + dropped.join(',') : '' }); continue; }

      const orderBy = myCols.includes('id') ? 'id' : myCols[0];
      const colList = cols.map(c => `"${c}"`).join(',');
      let moved = 0;
      for (let offset = 0; ; offset += BATCH) {
        const [rows] = await my.query(
          `SELECT ${cols.map(c => '`' + c + '`').join(',')} FROM \`${t}\` ORDER BY \`${orderBy}\` LIMIT ? OFFSET ?`, [BATCH, offset]);
        if (!rows.length) break;
        const values = [], tuples = [];
        rows.forEach((r, i) => {
          tuples.push('(' + cols.map((c, j) => '$' + (i * cols.length + j + 1)).join(',') + ')');
          cols.forEach(c => values.push(cleanValue(t, c, r[c], warn)));
        });
        // id를 그대로 넣어야 하므로 identity(BY DEFAULT) 컬럼에 명시값 허용
        await pg.query(`INSERT INTO ${t} (${colList}) VALUES ${tuples.join(',')}`, values);
        moved += rows.length;
        if (rows.length < BATCH) break;
      }
      const pgCount = (await pg.query(`SELECT COUNT(*)::int AS n FROM ${t}`)).rows[0].n;
      report.push({ table: t, mysql: Number(srcCount), pg: pgCount, note: pgCount === Number(srcCount) ? 'OK' : '❌ 불일치' });
      console.log(`  → ${t}: ${moved}행`);
    }

    if (!DRY_RUN) {
      // identity 시퀀스를 MAX(id) 다음으로 — 안 하면 다음 INSERT가 1번부터 시작해 PK 충돌
      // MySQL AUTO_INCREMENT 카운터가 더 크면(삭제·ON DUPLICATE KEY로 번호가 소모된 경우) 그 값을 따라 번호 체계를 그대로 잇는다.
      const [aiRows] = await my.query(
        'SELECT table_name AS t, auto_increment AS ai FROM information_schema.tables WHERE table_schema=?', [myDb]);
      const autoInc = {};
      aiRows.forEach(r => { autoInc[r.t || r.TABLE_NAME] = Number(r.ai || r.AUTO_INCREMENT) || 0; });
      for (const t of IDENTITY_TABLES) {
        await pg.query(
          `SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST(COALESCE((SELECT MAX(id) FROM ${t}),0)+1, $1::bigint, 1), false)`,
          [autoInc[t] || 0]);
      }
      const bad = report.filter(r => r.note === '❌ 불일치');
      if (bad.length) throw new Error('행 수 불일치: ' + bad.map(r => r.table).join(', '));
      await pg.query('COMMIT');
      await pg.query('ANALYZE');
    }

    console.table(report);
    if (warnings.size) {
      console.log('경고:');
      for (const [m, n] of warnings) console.log(`  - ${m} (${n}건)`);
    }
    if (DRY_RUN) await pg.query('ROLLBACK');
    console.log(DRY_RUN ? '🔎 dry-run 완료 (대상 DB 변경 없음)' : '🎉 이관 완료');
  } catch (e) {
    await pg.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    pg.release();
    await my.end();
    await pgPoolWrap.end();
  }
}

main().catch(e => { console.error('❌ 이관 실패:', e.message); process.exit(1); });
