import { mount } from 'svelte'
import '@fontsource-variable/schibsted-grotesk/index.css'
import '@fontsource-variable/martian-mono/wght.css'
import './ui/app.css'
import App from './ui/App.svelte'

mount(App, { target: document.getElementById('app')! })
