// The ids that the board's elements carry (views/column.ts), for code that starts from what is on
// the screen: the drag and the motion of the board.

// cardIdOf is the id of the card that el shows, "" when it shows none.
export function cardIdOf(el: Element | null | undefined): string {
  return el?.getAttribute("data-card-id") ?? "";
}

// columnIdOf is the id of the column that el is or lies in, "" outside of one.
export function columnIdOf(el: Element): string {
  return el.closest("[data-column-id]")?.getAttribute("data-column-id") ?? "";
}

export function columnsOf(board: Element): HTMLElement[] {
  return Array.from(board.querySelectorAll<HTMLElement>("[data-column-id]"));
}
