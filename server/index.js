import { createApp } from './app.js'
import { scheduled, queue } from './sync.js'

export { MoodleAuth } from './auth.js'
export { MoodleCoordinator } from './cache.js'

const app = createApp()
export default { fetch: app.fetch, scheduled, queue }
