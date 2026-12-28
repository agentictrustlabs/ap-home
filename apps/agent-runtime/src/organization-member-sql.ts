// Spec 470. Each private service owns a separate operational index. Never persist evidence or keys here.
type Scalar = string | number | null;
type Row = Record<string, Scalar>;
export interface MembershipSql {
  exec(query: string, ...args: Scalar[]): Row[];
  transaction<T>(run: () => T): T;
}

export function membershipSql(storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>): MembershipSql {
  return {
    exec: (query, ...args) => storage.sql.exec<Row>(query, ...args).toArray(),
    transaction: run => storage.transactionSync(run),
  };
}
