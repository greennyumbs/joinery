import type { IRelation } from './types';

/** `orders_t8_2026_11_18`, `log_p202611`: a name, perhaps a short tag such as t8, then a year and month or a full date. */
const DATED = /^(.+?)(?:_[a-z]+\d+)?_[a-z]?\d{4}_?\d{2}(?:_?\d{2})?$/;

export interface IPartitioned {
  relation: IRelation;
  partitions: IRelation[];
}

/** Puts the partitions of one schema below their table. A dated name counts too, for tables split by hand or detached. */
export function groupPartitions(relations: IRelation[]): IPartitioned[] {
  const byName = new Map(relations.map((r) => [r.name, r]));
  const parents = new Set(relations.map((r) => r.parent));
  const parentOf = (r: IRelation) => {
    if (r.parent) return r.parent;
    const base = r.kind === 'table' && !parents.has(r.name) ? byName.get(DATED.exec(r.name)?.[1] ?? '') : undefined;
    // Only a table that stands on its own, so there is one level and nothing gets lost.
    return base?.kind === 'table' && !base.parent && !DATED.test(base.name) ? base.name : undefined;
  };
  const below = new Map<string | undefined, IRelation[]>([[undefined, []]]);
  for (const r of relations) {
    const parent = parentOf(r);
    if (!below.has(parent)) below.set(parent, []);
    below.get(parent)!.push(r);
  }
  return below.get(undefined)!.map((relation) => ({ relation, partitions: below.get(relation.name) ?? [] }));
}
