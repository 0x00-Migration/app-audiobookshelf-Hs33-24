const { requestIdentity, withStudyBook, fail, respondStudyException } = require('./study-card-routes.cjs')
const { planSchedule } = require('./study-schedule.cjs')

const schedulePath = '/items/:id/study-schedule'

function registerStudyScheduleRoutes(router, database) {
  const request = (replace) => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const identity = requestIdentity(req)
      if (Object.keys(req.query).length) fail('INVALID_INPUT')
      const schedule = await withStudyBook(database, identity, replace, ({ item, scope, progress, store }) => {
        if (!item.media.hasAudioTracks) fail('POSITION_UNAVAILABLE')
        if (!replace) return store.getSchedule(scope)
        const { duration, chapters } = item.media
        const result = planSchedule(req.body, { duration, chapters, progress })
        if (result.error) fail(result.error)
        return store.replaceSchedule(scope, result.schedule)
      })
      return res.json({ schedule })
    } catch (error) {
      return respondStudyException(res, error)
    }
  }
  router.get(schedulePath, request(false))
  router.post(schedulePath, request(true))
}

module.exports = registerStudyScheduleRoutes
