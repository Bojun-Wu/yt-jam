export function enablePlaylistDrag(
  container: HTMLElement,
  move: (id: string, anchor: string, after: boolean) => void,
) {
  let drag: { pointer: number; id: string } | undefined

  function targetAt(event: PointerEvent) {
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.queue-item')
    if (!row || !container.contains(row) || row.dataset.entry === drag?.id) return
    const bounds = row.getBoundingClientRect()
    return { row, after: event.clientY >= bounds.top + bounds.height / 2 }
  }

  function clearIndicator() {
    container.querySelector('.drop-before, .drop-after')?.classList.remove('drop-before', 'drop-after')
  }

  container.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || drag) return
    const handle = (event.target as Element).closest<HTMLButtonElement>('.drag-handle')
    const id = handle?.closest<HTMLElement>('.queue-item')?.dataset.entry
    if (!handle || handle.disabled || !id) return
    drag = { pointer: event.pointerId, id }
    container.setPointerCapture(event.pointerId)
    handle.focus({ preventScroll: true })
    handle.closest('.queue-item')?.classList.add('dragging')
    event.preventDefault()
  })
  container.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return
    clearIndicator()
    const target = targetAt(event)
    if (target) target.row.classList.add(target.after ? 'drop-after' : 'drop-before')
  })
  const end = (event: PointerEvent) => {
    if (!drag || drag.pointer !== event.pointerId) return
    const target = event.type === 'pointerup' ? targetAt(event) : undefined
    const { id } = drag
    drag = undefined
    clearIndicator()
    container.querySelector('.dragging')?.classList.remove('dragging')
    if (target?.row.dataset.entry) move(id, target.row.dataset.entry, target.after)
  }
  container.addEventListener('pointerup', end)
  container.addEventListener('pointercancel', end)
  container.addEventListener('lostpointercapture', end)
  container.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const handle = (event.target as Element).closest<HTMLButtonElement>('.drag-handle')
    const row = handle?.closest<HTMLElement>('.queue-item')
    if (!row?.dataset.entry || handle?.disabled) return
    const after = event.key === 'ArrowDown'
    const anchor = (after ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null
    if (!anchor?.dataset.entry) return
    event.preventDefault()
    move(row.dataset.entry, anchor.dataset.entry, after)
  })
}
