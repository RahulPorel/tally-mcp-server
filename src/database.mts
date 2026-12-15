import duckdb from '@duckdb/node-api';
import crypto from 'node:crypto';
import { currentMcpContext, type CompanyAuthorizer, type VerifiedPrincipal } from './auth/context.mjs';
import { ModelPullReportOutputFieldInfo } from './models.mjs';
import { reportColumnMetadata } from './tally.mjs';
import { parseIntEnv } from './utility.mjs';

const instance = await duckdb.DuckDBInstance.create(':memory:');
const conn = await instance.connect();
const tableOwnership = new Map<string, { ownerOid?: string; tenantId?: string; company?: string }>();

export function checkTableAccess(
    tableId: string,
    opts: {
        ownerOid?: string;
        tenantId?: string;
        policy?: CompanyAuthorizer;
        principal?: VerifiedPrincipal;
        requireOwner?: boolean;
    }
): string | null {
    const meta = tableOwnership.get(tableId);
    if (opts.requireOwner) {
        if (!meta || !meta.ownerOid) {
            return 'Unknown or expired table reference for this authenticated session.';
        }
        if (meta.ownerOid !== opts.ownerOid || (meta.tenantId && meta.tenantId !== opts.tenantId)) {
            return 'Access denied: cached table belongs to another principal.';
        }
    }
    if (opts.policy && meta?.company) {
        if (!opts.policy.isCompanyAllowed(opts.principal, meta.company)) {
            return 'Access denied for company associated with this cached table.';
        }
    }
    return null;
}

// Disable external file access to prevent DuckDB file-system escape attacks
await conn.run("SET enable_external_access = false;");

// SQL safety: only allow SELECT statements, block dangerous keywords and file-access functions
const SQL_BLOCKED_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|REPLACE|MERGE|COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|CALL|EXECUTE|EXEC|PRAGMA|SET|GRANT|REVOKE)\b/i;
const SQL_BLOCKED_FUNCTIONS = /\b(read_csv_auto|read_csv|read_parquet|read_json|read_json_auto|read_text|read_blob|write_csv|write_parquet|httpfs|http_get|http_post|glob|system|getenv)\b/i;

export function validateSQL(sql: string): string | null {
    const trimmed = sql.trim().replace(/;+$/, '').trim();
    if (!trimmed) return 'Empty SQL query';
    
    // Must start with SELECT or WITH (for CTEs)
    if (!/^\s*(SELECT|WITH)\b/i.test(trimmed)) {
        return 'Only SELECT queries are allowed';
    }
    
    // Block dangerous statements that could be embedded (e.g., in subqueries or unions)
    if (SQL_BLOCKED_PATTERN.test(trimmed)) {
        const match = trimmed.match(SQL_BLOCKED_PATTERN);
        return `Blocked SQL keyword: ${match?.[0]?.toUpperCase()}`;
    }
    
    // Block file-access and system functions
    if (SQL_BLOCKED_FUNCTIONS.test(trimmed)) {
        const match = trimmed.match(SQL_BLOCKED_FUNCTIONS);
        return `Blocked function: ${match?.[0]}`;
    }
    
    return null; // valid
}

const generateRandomString = (): string => {
    return 't_' + crypto.randomUUID().replace(/-/g, '');
};

/**
 * The day number DuckDB stores for a date: days since 1970-01-01, counted from the date's LOCAL
 * calendar day. Tally's dates are parsed as local midnight, and local midnight is still the
 * previous day in UTC anywhere ahead of UTC. Dividing getTime() by a day therefore stored every
 * date one day early in India (UTC+5:30): a voucher of 1 November read back as 31 October.
 */
export function calendarDaysSinceEpoch(value: Date): number {
    return Math.round(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / (1000 * 60 * 60 * 24));
}

export function cacheTable(
    reportName: string,
    data: any[],
    ownerMeta?: { ownerOid?: string; tenantId?: string; company?: string }
): Promise<string> {

    return new Promise<string>(async (resolve, reject) => {
        try {
            // no table to be created if no data is found
            if (!data || data.length === 0)
                return resolve('');

            const reqCtx = currentMcpContext();
            const columns: ModelPullReportOutputFieldInfo[] = reportColumnMetadata(reportName) || [];

            // generate a random table name
            const tableId = generateRandomString();

            let sqlCreateTable = `CREATE OR REPLACE TABLE ${tableId} (`;

            // iterate through each column to create table schema columns
            for (const col of columns) {
                let sqlDataType = '';
                if (col.datatype === 'number')
                    sqlDataType = 'DECIMAL(18,4)';
                else if (col.datatype === 'boolean')
                    sqlDataType = 'BOOLEAN';
                else if (col.datatype === 'date')
                    sqlDataType = 'DATE';
                else
                    sqlDataType = 'TEXT';

                sqlCreateTable += `${col.name} ${sqlDataType}, `;
            }


            sqlCreateTable = sqlCreateTable.slice(0, -2); // remove trailing comma
            sqlCreateTable += `);`;
            await conn.run(sqlCreateTable);

            // iterate through each row to insert data
            const dbAppender = await conn.createAppender(tableId);

            for (const row of data) {
                for (const col of columns) {
                    let value = row[col.name];
                    if (col.datatype === 'number') {
                        if (!isNaN(value)) {
                            const n = BigInt(Math.round(value * 10000)); // 4 decimal places
                            const _value = new duckdb.DuckDBDecimalValue(n, 18, 4);
                            dbAppender.appendDecimal(_value);
                        }
                        else {
                            dbAppender.appendNull();
                        }
                    }
                    else if (col.datatype === 'boolean' && typeof value === 'boolean') {
                        dbAppender.appendBoolean(value);
                    }
                    else if (col.datatype === 'date') {
                        if (typeof value === 'object' && value instanceof Date) {
                            const daysSinceEpoch = calendarDaysSinceEpoch(value);
                            const _value = new duckdb.DuckDBDateValue(daysSinceEpoch);
                            dbAppender.appendDate(_value);
                        }
                        else {
                            dbAppender.appendNull();
                        }
                    }
                    else {
                        dbAppender.appendVarchar(value || '');
                    }
                }
                dbAppender.endRow(); // append the row
            }
            dbAppender.closeSync(); // commit output into the table

            tableOwnership.set(tableId, {
                ownerOid: ownerMeta?.ownerOid ?? reqCtx?.principal?.objectId,
                tenantId: ownerMeta?.tenantId ?? reqCtx?.principal?.tenantId,
                company: ownerMeta?.company ?? reqCtx?.targetCompany,
            });

            // set timeout to drop the table after configured retention period
            const tableRetentionMs = parseIntEnv(process.env.DB_TABLE_RETENTION_MS, 900000); // default 15 min
            setTimeout(async () => {
                tableOwnership.delete(tableId);
                await conn.run(`DROP TABLE IF EXISTS ${tableId};`);
            }, tableRetentionMs).unref();

            resolve(tableId);
        } catch (err) {
            reject(err);
            console.error(JSON.stringify(err));
        }
    });
}

export async function executeSQL(sql: string): Promise<string> {
    return new Promise<string>(async (resolve, reject) => {
        try {
            const result = await conn.runAndReadAll(sql);
            const lstHeader = result.columnNames();
            const lstDataType = result.columnTypes()
            const lstData = result.getRows();

            // write header with tab separated values
            let retval = lstHeader.join('\t') + '\n';

            // iterate through each row and append tab separated values
            for (let r = 0; r < lstData.length; r++) {
                let lstRowValue: string[] = [];
                for (let c = 0; c < lstHeader.length; c++) {
                    let dataType = lstDataType[c];
                    let cellValue = lstData[r][c]?.valueOf();
                    let cellText  = lstData[r][c]?.toString() || '';
                    if (dataType.typeId === duckdb.DuckDBTypeId.DATE) {
                        // convert date to YYYY-MM-DD format
                        if (cellValue && typeof cellValue === 'object' && cellValue instanceof Date)
                            cellText = cellValue.toISOString().substring(0,10);
                    }
                    else if (dataType.typeId === duckdb.DuckDBTypeId.DECIMAL) {
                        // convert decimal to number to get rid of extra 0
                        if (cellValue && cellValue instanceof duckdb.DuckDBDecimalValue)
                            cellText = cellValue.toDouble().valueOf().toString();
                    }
                    lstRowValue.push(cellText);
                }
                retval += lstRowValue.join('\t') + '\n';
            }
            //remove last newline
            retval = retval.slice(0, -1);

            resolve(retval);
        } catch (err) {
            reject(err);
            console.error(JSON.stringify(err));
        }
    });
}

export interface DuckDbStructuredColumn {
    name: string;
    type: 'string' | 'number' | 'date' | 'boolean';
}

export interface DuckDbStructuredResult {
    columns: DuckDbStructuredColumn[];
    rows: Array<Array<string | number | Date | boolean | null>>;
    truncated: boolean;
}

export async function executeSQLStructured(sql: string, maxRows: number = 50000): Promise<DuckDbStructuredResult> {
    const result = await conn.runAndReadAll(sql);
    const lstHeader = result.columnNames();
    const lstDataType = result.columnTypes();
    const lstData = result.getRows();

    const columns: DuckDbStructuredColumn[] = lstHeader.map((name, c) => {
        const t = lstDataType[c]?.typeId;
        if (t === duckdb.DuckDBTypeId.DATE) return { name, type: 'date' };
        if (t === duckdb.DuckDBTypeId.BOOLEAN) return { name, type: 'boolean' };
        if (
            t === duckdb.DuckDBTypeId.DECIMAL ||
            t === duckdb.DuckDBTypeId.DOUBLE ||
            t === duckdb.DuckDBTypeId.FLOAT ||
            t === duckdb.DuckDBTypeId.INTEGER ||
            t === duckdb.DuckDBTypeId.BIGINT ||
            t === duckdb.DuckDBTypeId.SMALLINT ||
            t === duckdb.DuckDBTypeId.TINYINT
        ) {
            return { name, type: 'number' };
        }
        return { name, type: 'string' };
    });

    const truncated = lstData.length > maxRows;
    const limit = Math.min(lstData.length, maxRows);
    const rows: Array<Array<string | number | Date | boolean | null>> = [];

    for (let r = 0; r < limit; r++) {
        const outRow: Array<string | number | Date | boolean | null> = [];
        for (let c = 0; c < columns.length; c++) {
            const raw = lstData[r][c];
            if (raw === null || raw === undefined) {
                outRow.push(null);
                continue;
            }
            const colType = columns[c]!.type;
            const val = raw.valueOf();
            if (colType === 'date') {
                if (val instanceof Date) outRow.push(val.toISOString().slice(0, 10));
                else outRow.push(raw.toString());
            } else if (colType === 'number') {
                if (val instanceof duckdb.DuckDBDecimalValue) outRow.push(val.toDouble().valueOf());
                else if (typeof val === 'bigint') outRow.push(Number(val));
                else if (typeof val === 'number') outRow.push(val);
                else {
                    const parsed = Number(raw.toString());
                    outRow.push(Number.isFinite(parsed) ? parsed : raw.toString());
                }
            } else if (colType === 'boolean') {
                outRow.push(Boolean(val));
            } else {
                outRow.push(raw.toString());
            }
        }
        rows.push(outRow);
    }

    return { columns, rows, truncated };
}