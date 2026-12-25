// The paper of a column, which is its colour on the board. It comes from the id of the column alone, so
// a column keeps its colour whatever happens to it and to the others, and everybody sees the same one. A
// Done column has the green paper instead (views/column.ts).
import { newId } from "../crypto/secrets";

const PAPERS = 4; // app.css, data-paper: yellow, peach, blue, lilac

// paperOf is the number of a column's paper, 0 to 3. The app picks the ids of new columns so that
// neighbours differ; in older boards and from API clients two columns can have the same one.
export const paperOf = (columnId: string): number => columnId.charCodeAt(0) % PAPERS;

// newColumnId makes the id of a new column whose paper is wanted.
export function newColumnId(wanted: (paper: number) => boolean): string {
  let id;
  do id = newId(8);
  while (!wanted(paperOf(id)));
  return id;
}
