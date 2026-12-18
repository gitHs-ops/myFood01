// ── PostgreSQL 연결 + mysql2 호환 어댑터 ─────────────────────────
// MySQL(mysql2/promise) → PostgreSQL(pg) 이행용 얇은 래퍼.
// server.js의 호출 형태(pool.execute → [rows], getConnection/beginTransaction/commit/rollback/release,
// result.insertId / result.affectedRows)를 그대로 유지해 이행 diff를 SQL 문법 수정에만 한정한다.
//
//  - 플레이스홀더 '?' → '$1,$2,…' 자동 변환 (문자열 리터럴·"식별자" 안의 '?'는 건드리지 않음)
//  - SELECT(또는 RETURNING 있는 DML)  → [rows, fields]
//  - INSERT/UPDATE/DELETE             → [{ affectedRows, insertId, rows }]
//      insertId는 'INSERT … RETURNING id' 로 받은 첫 행의 id. RETURNING 없으면 undefined.
//  - 값 타입은 mysql2(timezone:'+09:00') 시절과 같게 맞춘다 (아래 setTypeParser 참고)
require('dotenv').config();
const { Pool, types } = require('pg');

// ── 타입 파서 — mysql2 시절 반환값과 동일하게 ─────────────────────
// INT8(bigint, COUNT(*)·SUM(int)·updated_at 등): mysql2는 number로 줬다. pg 기본은 문자열 → number로.
types.setTypeParser(20, v => (v === null ? null : Number(v)));
// DATE: 'YYYY-MM-DD' 문자열 그대로. 코드 쪽 toKSTDateStr()가 문자열이면 앞 10자리만 쓰므로 결과 동일.
types.setTypeParser(1082, v => v);
// TIMESTAMP(without tz, = MySQL DATETIME): mysql2 옵션 timezone:'+09:00' 은 DB의 벽시계 값을
// "+09:00 시각"으로 해석한 Date를 돌려줬다. 응답 변환(toTS: +9h, toKSTDateStr: +9h)이 그 전제에 맞춰져
// 있으므로 똑같이 해석해 준다. (DB에 저장된 값 자체는 세션 타임존 UTC 기준 벽시계 — MySQL 때와 동일)
types.setTypeParser(1114, v => (v === null ? null : new Date(v.replace(' ', 'T') + '+09:00')));
// NUMERIC(DECIMAL): mysql2와 마찬가지로 문자열 유지(코드에서 Number() 처리 중) — 기본값 그대로.

// ── 연결 설정 ─────────────────────────────────────────────────
// Railway Postgres 플러그인은 DATABASE_URL(또는 PG* 개별 변수)을 주입한다.
function _sslOption() {
  const mode = (process.env.PGSSLMODE || '').toLowerCase();
  if (mode === 'disable') return false;
  if (mode === 'require' || mode === 'no-verify') return { rejectUnauthorized: false };
  return undefined;   // 기본: DATABASE_URL의 sslmode 파라미터를 따름
}
const pgPool = new Pool({
  connectionString: process.env.DATABASE_URL || undefined,   // 없으면 PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE 사용
  max: Number(process.env.PG_POOL_MAX) || 10,
  ssl: _sslOption(),
  // NOW()/CURRENT_DATE 기준 — MySQL(Railway 기본 UTC)과 같게 UTC로 고정.
  options: '-c TimeZone=UTC',
});
pgPool.on('error', e => console.error('[pg] idle client error:', e.message));

// ── '?' → '$n' 변환 ──────────────────────────────────────────
const _sqlCache = new Map();
function toPgSql(sql) {
  const hit = _sqlCache.get(sql);
  if (hit !== undefined) return hit;
  let out = '', n = 0, q = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (q) {                               // 리터럴/식별자 내부
      out += ch;
      if (ch === q) {
        if (sql[i + 1] === q) { out += sql[++i]; }   // '' 또는 "" 이스케이프
        else q = null;
      }
    } else if (ch === "'" || ch === '"') { q = ch; out += ch; }
    else if (ch === '?') { out += '$' + (++n); }
    else out += ch;
  }
  if (_sqlCache.size < 2000) _sqlCache.set(sql, out);
  return out;
}

function _wrapResult(r) {
  const cmd = r.command;
  if (cmd === 'INSERT' || cmd === 'UPDATE' || cmd === 'DELETE') {
    const header = { affectedRows: r.rowCount, insertId: undefined, rows: r.rows };
    if (r.rows && r.rows.length && r.rows[0].id !== undefined) header.insertId = r.rows[0].id;
    return [header, r.fields];
  }
  return [r.rows, r.fields];
}

async function _run(client, sql, params) {
  const text = toPgSql(sql);
  const values = (params || []).map(v => (v === undefined ? null : v));   // mysql2는 undefined를 거부, pg는 null 처리
  return _wrapResult(await client.query(text, values));
}

// ── mysql2 Connection 흉내 ────────────────────────────────────
class Conn {
  constructor(client) { this.client = client; this.inTx = false; this._released = false; }
  execute(sql, params) { return _run(this.client, sql, params); }
  query(sql, params)   { return _run(this.client, sql, params); }
  async beginTransaction() { await this.client.query('BEGIN'); this.inTx = true; }
  async commit()   { await this.client.query('COMMIT');   this.inTx = false; }
  async rollback() {
    try { await this.client.query('ROLLBACK'); } catch (e) { /* 이미 끊긴 연결 등 */ }
    this.inTx = false;
  }
  // 트랜잭션을 열어둔 채 반환하면 pg에서는 다음 사용자가 그 트랜잭션(또는 aborted 상태)을 물려받는다.
  // mysql2 시절 코드 중 rollback 없이 release 하는 경로가 있어, 여기서 안전하게 정리한다.
  release() {
    if (this._released) return;
    this._released = true;
    if (this.inTx) {
      this.inTx = false;
      this.client.query('ROLLBACK').then(() => this.client.release(), e => this.client.release(e));
    } else {
      this.client.release();
    }
  }
}

const pool = {
  execute(sql, params) { return _run(pgPool, sql, params); },
  query(sql, params)   { return _run(pgPool, sql, params); },
  async getConnection() { return new Conn(await pgPool.connect()); },
  end() { return pgPool.end(); },
  pg: pgPool,
};

// pg 에러코드 — server.js에서 MySQL 코드(ER_DUP_ENTRY 등) 대신 사용
const PG_ERR = {
  UNIQUE_VIOLATION: '23505',
  DEADLOCK:         '40P01',
  SERIALIZATION:    '40001',
};

module.exports = { pool, toPgSql, PG_ERR };
