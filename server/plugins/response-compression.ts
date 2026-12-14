import { compressJsonResponse } from '../utils/responseCompression'

export default defineNitroPlugin(app => {
  app.hooks.hook('beforeResponse', compressJsonResponse)
})
