import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import './styles.css'

const container = document.getElementById('root')
if (container === null) throw new Error('renderer_root_missing')
createRoot(container).render(<App />)
