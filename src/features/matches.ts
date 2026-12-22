import type { Query, QueryMatch } from "@typeonce/ritmo/Query"
import type { QueryHandle } from "@typeonce/ritmo/System"

/**
 * A query's entities in the order they were spawned (ascending id), each to
 * read and write through the query it came from
 * (`queries.x.read(entity, "health")`). The engine's `each()` groups entities
 * by the components they hold, so a body that catches fire would change its
 * turn; who acts first (random draws, ties, who is hit first) must not depend
 * on that. An array, so entities can be found, filtered, and kept for the
 * rest of the step; not beyond it.
 */
export const matches = <Q extends Query.Any>(query: QueryHandle<Q>): Array<QueryMatch<Q>> => {
  const found: Array<QueryMatch<Q>> = []
  query.eachById((batch, index) => {
    const match = query.get(batch.entities[index]!)
    if (match.ok) found.push(match.value)
  })
  return found
}
