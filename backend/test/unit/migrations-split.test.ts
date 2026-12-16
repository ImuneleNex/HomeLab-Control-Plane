import { describe, expect, it } from 'vitest';
import { splitStatements } from '../../src/db/migrations.js';

describe('migration statement splitter', () => {
  it('splits plain statements and drops trailing semicolons', () => {
    const stmts = splitStatements('CREATE TABLE a (x INT);\nCREATE TABLE b (y INT);\n');
    expect(stmts).toEqual(['CREATE TABLE a (x INT)', 'CREATE TABLE b (y INT)']);
  });

  it('ignores semicolons inside strings, comments and dollar-quoted bodies', () => {
    const sql = `-- comment; still comment
CREATE TABLE a (x TEXT DEFAULT 'a;b');
/* block; comment */
CREATE FUNCTION f() RETURNS void AS $body$ BEGIN
  PERFORM 'x;y';
END; $body$ LANGUAGE plpgsql;`;
    const stmts = splitStatements(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toContain("'a;b'");
    expect(stmts[1]).toContain('/* block; comment */');
    expect(stmts[1]).toContain('$body$');
    expect(stmts[1]).toContain('END; $body$ LANGUAGE plpgsql');
  });

  it('keeps CREATE TRIGGER ... BEGIN ... END; as one statement', () => {
    const sql = `CREATE TRIGGER t AFTER INSERT ON a
BEGIN
  UPDATE b SET n = CASE WHEN n > 0 THEN n + 1 ELSE 1 END;
  INSERT INTO c VALUES (1);
END;
CREATE TABLE d (id INT);`;
    const stmts = splitStatements(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toContain('UPDATE b SET n = CASE');
    expect(stmts[0]).toContain('INSERT INTO c');
    expect(stmts[0]!.endsWith('END')).toBe(true);
    expect(stmts[1]).toBe('CREATE TABLE d (id INT)');
  });
});
