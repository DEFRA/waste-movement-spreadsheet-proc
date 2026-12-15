export const pathTo = (route, params) => {
  const routeParams = route.match(/\{\w+\*?\}/g)

  for (const r of routeParams) {
    const parts = r.match(/\{(\w+)\*?\}/)
    const src = params[parts[1]]
    const dst = parts[0]
    const key = parts[1]

    if (src) {
      route = route.replace(dst, src)
    } else {
      throw new Error(`Missing key ${key} in route ${route}`)
    }
  }
  return route
}
