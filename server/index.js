import { createApp } from './app.js'

export { MoodleAuth } from './auth.js'
export { MoodleCoordinator } from './cache.js'

const app = createApp()
export default { fetch: app.fetch }
