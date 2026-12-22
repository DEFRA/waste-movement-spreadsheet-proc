import { authCheck } from '#/routes/auth-check.js'
import { health } from '#/routes/health.js'
import { downloadFile } from '#/routes/download-file.js'
import { uploadStatus } from '#/routes/upload-status.js'

export const router = {
  plugin: {
    name: 'router',
    register: (server, _options) => {
      server.route([health, authCheck, uploadStatus, downloadFile])
    }
  }
}
