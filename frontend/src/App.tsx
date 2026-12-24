
import { useState } from 'react'
import './App.css'

type Note = {
  id: number
  title: string
  text: string
  x: number
  y: number
  color: string
}
type Shape = {
  id: number
  type: 'rect' | 'ellipse'
  x: number
  y: number
}

function App() {
  const [notes, setNotes] = useState<Note[]>([
    { id: 1, title: 'Welcome to Mirro!', text: 'Your ideas start here.', x: 150, y: 120, color: '#fff1a8' },
    { id: 2, title: 'Brainstorming', text: 'What should we build today?', x: 450, y: 280, color: '#d9f5e6' },
    { id: 3, title: 'Next steps', text: 'Collaborate. Create. Share.', x: 700, y: 100, color: '#e4ddff' },
  ])

  const [draggingId, setDraggingId] = useState<number | null>(null)
  
  const [shapes, setShapes] = useState<Shape[]>([])
  function handleMouseDown(id: number) {
    setDraggingId(id)
  }

  function handleMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    if (draggingId === null) return

    const canvas = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - canvas.left
    const y = e.clientY - canvas.top

    setNotes(previous =>
      previous.map(note =>
        note.id === draggingId
          ? { ...note, x: x - 90, y: y - 70 }
          : note
      )
    )
  }

  function handleMouseUp() {
    setDraggingId(null)
  }

  function addStickyNote() {
  const newNote: Note = {
    id: Date.now(),
    title: 'New Note',
    text: 'Write your ideas here...',
    x: 250,
    y: 180,
    color: '#fff1a8',
  }

  setNotes(previous => [...previous, newNote])
}

function updateNote(id: number, field: 'title' | 'text', value: string) {
  setNotes(previous =>
    previous.map(note =>
      note.id === id ? { ...note, [field]: value } : note
    )
  )
}
function deleteNote(id: number) {
  setNotes(previous => previous.filter(note => note.id !== id))
}
function addShape(type: 'rect' | 'ellipse') {
  const newShape: Shape = {
    id: Date.now(),
    type,
    x: 300,
    y: 200,
  }

  setShapes(previous => [...previous, newShape])
}
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">Mirro<span>.</span></div>
        <div className="board-name">My Workspace / Untitled Board</div>
        <div className="top-actions">
          <button className="share-btn">Share</button>
          <div className="avatar">A</div>
        </div>
      </header>

      <main className="workspace">
        <aside className="sidebar">
          <h3>Tools</h3>
          <button>↖ Select</button>
          <button onClick={addStickyNote}>▧ Sticky note</button>
          <button onClick={() => addShape('rect')}>□ Rectangle</button>
          <button onClick={() => addShape('ellipse')}>○ Circle</button>
          <button>T Text</button>
          <button>↗ Connector</button>
          <div className="sidebar-bottom">
            <p>AI Facilitator</p>
            <button className="ai-btn">✦ Ask AI</button>
          </div>
        </aside>

        <section
          className="canvas"
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div className="canvas-label">Untitled Board</div>

          {notes.map(note => (
            <div
              key={note.id}
              className="sticky-note"
              style={{
                left: note.x,
                top: note.y,
                backgroundColor: note.color,
                cursor: draggingId === note.id ? 'grabbing' : 'grab',
              }}
              onMouseDown={() => handleMouseDown(note.id)}
            >
              <button
  className="delete-note"
  onClick={() => deleteNote(note.id)}
  onMouseDown={(e) => e.stopPropagation()}
>
  ×
</button>
             
<input
  className="note-title"
  value={note.title}
  onChange={(e) => updateNote(note.id, 'title', e.target.value)}
  onMouseDown={(e) => e.stopPropagation()}
/>

<textarea
  className="note-text"
  value={note.text}
  onChange={(e) => updateNote(note.id, 'text', e.target.value)}
  onMouseDown={(e) => e.stopPropagation()}
/>

            </div>
          ))}
{shapes.map(shape => (
  <div
    key={shape.id}
    className={`shape ${shape.type}`}
    style={{
      left: shape.x,
      top: shape.y,
    }}
  />
))}
          <div className="zoom-controls">
            <button>−</button>
            <span>100%</span>
            <button>+</button>
          </div>
        </section>
      </main>
    </div>
  )
}

export default App
