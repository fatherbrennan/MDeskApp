const destination = 'http://127.0.0.1:45432'
const pending = fetch(destination + '/worker-pending', {cache: 'no-store'}).catch(() => {})
const queued = fetch(destination + '/worker-queued', {cache: 'no-store'}).catch(() => {})
Promise.all([pending, queued]).then(() => fetch(destination + '/worker-after', {cache: 'no-store'})).catch(() => {})
