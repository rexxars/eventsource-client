import {CLOSED, CONNECTING, OPEN} from '../src/constants.js'
import type {createEventSource as CreateEventSourceFn, EventSourceMessage} from '../src/default.js'
import {unicodeLines} from './fixtures.js'
import {deferClose, expect, getCallCounter} from './helpers.js'
import type {TestRunner} from './waffletest/index.js'

export function registerTests(options: {
  environment: string
  runner: TestRunner
  port: number
  createEventSource: typeof CreateEventSourceFn
  fetch?: typeof fetch
}): TestRunner {
  const {createEventSource, port, fetch, runner, environment} = options

  // eslint-disable-next-line no-empty-function
  const browserTest = environment === 'browser' ? runner.registerTest : function noop() {}
  const test = runner.registerTest

  const baseUrl =
    typeof document === 'undefined'
      ? 'http://127.0.0.1'
      : `${location.protocol}//${location.hostname}`

  test('can connect, receive message, manually disconnect', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/`),
      fetch,
      onMessage,
    })

    await onMessage.waitForCallCount(1)

    expect(onMessage.callCount).toBe(1)
    expect(onMessage.lastCall.lastArg).toMatchObject({
      data: 'Hello, world!',
      event: 'welcome',
      id: undefined,
    })

    await deferClose(es)
  })

  test('can connect using URL only', async () => {
    const es = createEventSource(new URL(`${baseUrl}:${port}/`))
    for await (const event of es) {
      expect(event).toMatchObject({event: 'welcome'})
      await deferClose(es)
    }
  })

  test('can connect using URL string only', async () => {
    const es = createEventSource(`${baseUrl}:${port}/`)
    for await (const event of es) {
      expect(event).toMatchObject({event: 'welcome'})
      await deferClose(es)
    }
  })

  test('can handle unicode data correctly', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/unicode`),
      fetch,
      onMessage,
    })

    const messages: EventSourceMessage[] = []
    for await (const event of es) {
      if (event.event === 'unicode') {
        messages.push(event)
      }

      if (messages.length === 2) {
        break
      }
    }

    expect(messages[0].data).toBe(unicodeLines[0])
    expect(messages[1].data).toBe(unicodeLines[1])

    await deferClose(es)
  })

  test('will skip over comments (iterator)', async () => {
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/heartbeats`),
      fetch,
    })

    let counter = 0
    for await (const event of es) {
      expect(event.event).toBe('ping')
      expect(event.data).toBe(`Ping ${++counter} of 10`)

      if (counter === 10) {
        break
      }
    }

    await deferClose(es)
  })

  test('will skip over comments (onMessage)', async () => {
    const messageCounter = getCallCounter()
    const onDisconnect = getCallCounter()
    let counter = 0
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/heartbeats`),
      fetch,
      onMessage: (event) => {
        messageCounter()
        expect(event.event).toBe('ping')
        expect(event.data).toBe(`Ping ${++counter} of 10`)
        if (counter === 10) es.close()
      },
      onDisconnect,
    })

    await messageCounter.waitForCallCount(10)
  })

  test('will call `onComment` with comments, if provided', async () => {
    const onComment = getCallCounter()
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/heartbeats`),
      fetch,
      onComment,
    })

    await onComment.waitForCallCount(5)
    expect(onComment.firstCall.lastArg).toBe('❤️')
    expect(onComment.secondCall.lastArg).toBe('💚')

    await deferClose(es)
  })

  test('will reconnect with last received message id if server disconnects', async () => {
    const onMessage = getCallCounter()
    const onDisconnect = getCallCounter()
    const url = `${baseUrl}:${port}/counter`
    const es = createEventSource({
      url,
      fetch,
      onMessage,
      onDisconnect,
    })

    // While still receiving messages (we receive 3 at a time before it disconnects)
    await onMessage.waitForCallCount(1)
    expect(es.readyState, 'readyState').toBe(OPEN) // Open (connected)

    // While waiting for reconnect (after 3 messages it will disconnect and reconnect)
    await onDisconnect.waitForCallCount(1)
    expect(es.readyState, 'readyState').toBe(CONNECTING) // Connecting (reconnecting)
    expect(onMessage.callCount).toBe(3)

    // Will reconnect infinitely, stop at 8 messages
    await onMessage.waitForCallCount(8)

    expect(es.url).toBe(url)
    expect(onMessage.lastCall.lastArg).toMatchObject({
      data: 'Counter is at 8',
      event: 'counter',
      id: '8',
    })
    expect(es.lastEventId).toBe('8')
    expect(onMessage.callCount).toBe(8)

    await deferClose(es)
  })

  for (const outcome of ['eof', 'error'] as const) {
    test(`releases the response reader before reconnecting after ${outcome}`, async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (outcome === 'error') {
            controller.error(new Error('stream failed'))
          } else {
            controller.enqueue(new TextEncoder().encode('data: hello\n\n'))
            controller.close()
          }
        },
      })
      const onMessage = getCallCounter()
      let lockedOnReconnect: boolean | undefined
      const onScheduleReconnect = getCallCounter(() => {
        lockedOnReconnect = body.locked
      })
      const es = createEventSource({
        url: `${baseUrl}:${port}/`,
        fetch: async () => ({body, status: 200, redirected: false, url: `${baseUrl}:${port}/`}),
        onMessage,
        onScheduleReconnect,
      })
      try {
        await onScheduleReconnect.waitForCallCount(1)
        expect(lockedOnReconnect).toBe(false)
        expect(body.locked).toBe(false)
        expect(onMessage.callCount).toBe(outcome === 'eof' ? 1 : 0)
      } finally {
        es.close()
      }
    })
  }

  test('will not reconnect after explicit `close()`', async () => {
    const request = fetch || globalThis.fetch
    const onMessage = getCallCounter()
    const onDisconnect = getCallCounter()
    const onScheduleReconnect = getCallCounter()
    const clientId = Math.random().toString(36).slice(2)
    const url = `${baseUrl}:${port}/identified?client-id=${clientId}`
    const es = createEventSource({
      url,
      fetch,
      onMessage,
      onDisconnect,
      onScheduleReconnect,
    })

    // Should receive a message containing the number of listeners on the given ID
    await onMessage.waitForCallCount(1)
    expect(onMessage.lastCall.lastArg).toMatchObject({data: '1'})
    expect(es.readyState, 'readyState').toBe(OPEN) // Open (connected)

    // Explicitly disconnect. Should normally reconnect within ~250ms (server sends retry: 250)
    // but we'll close it before that happens
    es.close()
    expect(es.readyState, 'readyState').toBe(CLOSED)
    expect(onMessage.callCount).toBe(1)
    expect(onScheduleReconnect.callCount, 'onScheduleReconnect call count').toBe(0)

    // After 500 ms, there should still only be a single connect with this client ID
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await request(url).then((res) => res.json())).toMatchObject({clientIdConnects: 1})

    // Wait another 500 ms, just to be sure there are no slow reconnects
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await request(url).then((res) => res.json())).toMatchObject({clientIdConnects: 1})

    expect(onScheduleReconnect.callCount, 'onScheduleReconnect call count').toBe(0)
  })

  test('will not reconnect after explicit `close()` in `onScheduleReconnect`', async () => {
    const onMessage = getCallCounter()
    const onDisconnect = getCallCounter()
    const onScheduleReconnect = getCallCounter(() => es.close())

    const url = `${baseUrl}:${port}/counter`
    const es = createEventSource({
      url,
      fetch,
      onMessage,
      onDisconnect,
      onScheduleReconnect,
    })

    // Wait until first batch of messages is received (3 messages before server disconnects)
    await onMessage.waitForCallCount(3)

    // Wait until onDisconnect has been called (server closed connection)
    await onDisconnect.waitForCallCount(1)

    // Wait until onScheduleReconnect has been called where we call es.close()
    await onScheduleReconnect.waitForCallCount(1)

    expect(es.readyState, 'readyState').toBe(CLOSED)

    // Give some time to ensure no reconnects happen
    await new Promise((resolve) => setTimeout(resolve, 500))

    // connect will set readyState to CONNECTING, so if it's CLOSED here,
    // it means no reconnect was attempted
    expect(es.readyState, 'readyState').toBe(CLOSED)
  })

  test('will not reconnect after explicit `close()` in `onDisconnect`', async () => {
    const request = fetch || globalThis.fetch
    const onMessage = getCallCounter()
    const onDisconnect = getCallCounter(() => es.close())
    const onScheduleReconnect = getCallCounter()
    const clientId = Math.random().toString(36).slice(2)
    const url = `${baseUrl}:${port}/identified?client-id=${clientId}&auto-close=true`
    const es = createEventSource({
      url,
      fetch,
      onMessage,
      onDisconnect,
      onScheduleReconnect,
    })

    // Should receive a message containing the number of listeners on the given ID
    await onMessage.waitForCallCount(1)
    expect(onMessage.lastCall.lastArg, 'onMessage `event` argument').toMatchObject({data: '1'})
    expect(es.readyState, 'readyState').toBe(OPEN) // Open (connected)

    await onDisconnect.waitForCallCount(1)
    expect(es.readyState, 'readyState').toBe(CLOSED) // `onDisconnect` called first, closes ES.

    // After 50 ms, we should still be in closing state - no reconnecting
    expect(es.readyState, 'readyState').toBe(CLOSED)

    // After 500 ms, there should be no clients connected to the given ID
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await request(url).then((res) => res.json())).toMatchObject({clientIdConnects: 1})
    expect(es.readyState, 'readyState').toBe(CLOSED)

    // Wait another 500 ms, just to be sure there are no slow reconnects
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await request(url).then((res) => res.json())).toMatchObject({clientIdConnects: 1})
    expect(es.readyState, 'readyState').toBe(CLOSED)
  })

  test('can use async iterator, reconnects transparently', async () => {
    const onDisconnect = getCallCounter()
    const url = `${baseUrl}:${port}/counter`
    const es = createEventSource({
      url,
      fetch,
      onDisconnect,
    })

    let numMessages = 1
    for await (const event of es) {
      expect(event.event).toBe('counter')
      expect(event.data).toBe(`Counter is at ${numMessages}`)
      expect(event.id).toBe(`${numMessages}`)

      // Will reconnect infinitely, stop at 11 messages
      if (++numMessages === 11) {
        break
      }
    }

    expect(onDisconnect.callCount).toBe(3)
    await deferClose(es)
  })

  test('async iterator breaks out of loop without error when calling `close()`', async () => {
    const url = `${baseUrl}:${port}/counter`
    const es = createEventSource({
      url,
      fetch,
    })

    let hasSeenMessage = false
    for await (const {event} of es) {
      hasSeenMessage = true
      expect(event).toBe('counter')
      es.close()
    }

    expect(hasSeenMessage).toBe(true)
  })

  test('will have correct ready state throughout lifecycle', async () => {
    const onMessage = getCallCounter()
    const onConnect = getCallCounter()
    const onDisconnect = getCallCounter()
    const url = `${baseUrl}:${port}/slow-connect`
    const es = createEventSource({
      url,
      fetch,
      onMessage,
      onConnect,
      onDisconnect,
    })

    // Connecting
    expect(es.readyState, 'readyState').toBe(CONNECTING)

    // Connected
    await onConnect.waitForCallCount(1)
    expect(es.readyState, 'readyState').toBe(OPEN)

    // Disconnected
    await onDisconnect.waitForCallCount(1)
    expect(es.readyState, 'readyState').toBe(CONNECTING)

    // Closed
    await es.close()
    expect(es.readyState, 'readyState').toBe(CLOSED)
  })

  for (const exit of ['return', 'throw', 'close'] as const) {
    for (const pendingCount of [0, 1, 3]) {
      test(`iterator ${exit} settles ${pendingCount} pending reads and stays done`, async () => {
        const es = createEventSource({url: `${baseUrl}:${port}/`, fetch})
        const iterator = es[Symbol.asyncIterator]()
        try {
          expect((await iterator.next()).value.event).toBe('welcome')
          const results: IteratorResult<EventSourceMessage>[] = []
          for (let i = 0; i < pendingCount; i++) {
            iterator.next().then((result) => results.push(result))
          }

          if (exit === 'close') {
            es.close()
          } else if (exit === 'return') {
            expect(await iterator.return?.()).toMatchObject({done: true, value: undefined})
          } else {
            const error = new Error('consumer stopped')
            expect(await iterator.throw?.(error).catch((err) => err)).toBe(error)
          }
          // Observe promises settled by the synchronous cleanup, without waiting for more input.
          await Promise.resolve()
          expect(results.length).toBe(pendingCount)
          results.forEach((result) => expect(result).toMatchObject({done: true, value: undefined}))

          const after: IteratorResult<EventSourceMessage>[] = []
          iterator.next().then((result) => after.push(result))
          await Promise.resolve()
          expect(after.length).toBe(1)
          expect(after[0]).toMatchObject({done: true, value: undefined})
          if (exit !== 'close') expect(es.readyState).toBe(OPEN)
        } finally {
          es.close()
        }
      })
    }

    test(`repeated iterator ${exit} does not remove another subscriber`, async () => {
      const onMessage = getCallCounter()
      const es = createEventSource({url: `${baseUrl}:${port}/`, fetch, onMessage})
      const first = es[Symbol.asyncIterator]()
      const second = es[Symbol.asyncIterator]()
      const received: EventSourceMessage[] = []
      second.next().then(({value, done}) => {
        if (!done) received.push(value)
      })
      try {
        // For close, repeatedly finish the first iterator before closing the source below.
        for (let i = 0; i < 2; i++) {
          if (exit === 'throw') {
            const error = new Error('consumer stopped')
            expect(await first.throw?.(error).catch((err) => err)).toBe(error)
          } else {
            await first.return?.()
          }
        }
        await onMessage.waitForCallCount(1)
        await Promise.resolve()
        expect(received.length).toBe(1)
        expect(received[0].event).toBe('welcome')
        expect(es.readyState).toBe(OPEN)
        if (exit === 'close') {
          const ended: IteratorResult<EventSourceMessage>[] = []
          second.next().then((result) => ended.push(result))
          es.close()
          es.close()
          await Promise.resolve()
          expect(ended.length).toBe(1)
          expect(ended[0]).toMatchObject({done: true, value: undefined})
        }
      } finally {
        es.close()
      }
    })

    test(`iterator ${exit} discards buffered messages`, async () => {
      const onMessage = getCallCounter()
      const es = createEventSource({url: `${baseUrl}:${port}/`, fetch, onMessage})
      const iterator = es[Symbol.asyncIterator]()
      try {
        await onMessage.waitForCallCount(1)
        if (exit === 'close') {
          es.close()
        } else if (exit === 'throw') {
          const error = new Error('consumer stopped')
          expect(await iterator.throw?.(error).catch((err) => err)).toBe(error)
        } else {
          await iterator.return?.()
        }
        const results: IteratorResult<EventSourceMessage>[] = []
        iterator.next().then((result) => results.push(result))
        await Promise.resolve()
        expect(results.length).toBe(1)
        expect(results[0]).toMatchObject({done: true, value: undefined})
      } finally {
        es.close()
      }
    })
  }

  test('close settles all subscribers, including those without pending reads', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({url: `${baseUrl}:${port}/`, fetch, onMessage})
    const iterators = Array.from({length: 4}, () => es[Symbol.asyncIterator]())
    try {
      await onMessage.waitForCallCount(1)
      const results: IteratorResult<EventSourceMessage>[] = []
      for (const iterator of iterators.slice(1)) {
        await iterator.next()
        for (let i = 0; i < 3; i++) {
          iterator.next().then((result) => results.push(result))
        }
      }
      es.close()
      es.close()
      await Promise.resolve()
      expect(results.length).toBe(9)
      results.forEach((result) => expect(result).toMatchObject({done: true, value: undefined}))
      for (const iterator of iterators) {
        expect(await iterator.next()).toMatchObject({done: true, value: undefined})
      }
    } finally {
      es.close()
    }
  })

  test('breaking one iterator leaves other subscribers and callbacks connected', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({url: `${baseUrl}:${port}/counter`, fetch, onMessage})
    const other = es[Symbol.asyncIterator]()
    try {
      for await (const message of es) {
        expect(message.id).toBe('1')
        break
      }
      expect((await other.next()).value.id).toBe('1')
      expect((await other.next()).value.id).toBe('2')
      expect(onMessage.callCount).toBe(2)
      expect(es.readyState).toBe(OPEN)
    } finally {
      es.close()
    }
  })

  test('closed iterators stay done when the source reconnects with a new subscriber', async () => {
    let fresh: AsyncIterableIterator<EventSourceMessage> | undefined
    const onDisconnect = getCallCounter(({numCalls}) => {
      if (numCalls === 1) {
        es.close()
        fresh = es[Symbol.asyncIterator]()
        es.connect()
      }
    })
    const es = createEventSource({url: `${baseUrl}:${port}/counter`, fetch, onDisconnect})
    const old = es[Symbol.asyncIterator]()
    try {
      // Leave the first connection's messages buffered in the old iterator.
      await onDisconnect.waitForCallCount(1)
      expect((await fresh?.next())?.value.id).toBe('4')
      expect(es.readyState).toBe(OPEN)
      expect(await old.next()).toMatchObject({done: true, value: undefined})
    } finally {
      es.close()
    }
  })

  test('calling connect while already connected does nothing', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({
      url: `${baseUrl}:${port}/counter`,
      fetch,
      onMessage,
    })

    es.connect()
    await onMessage.waitForCallCount(1)
    es.connect()
    await onMessage.waitForCallCount(2)
    es.connect()

    await deferClose(es)
  })

  test('can pass an initial last received event id', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({
      url: `${baseUrl}:${port}/counter`,
      fetch,
      onMessage,
      initialLastEventId: '50000',
    })

    await onMessage.waitForCallCount(4)

    expect(es.lastEventId).toBe('50004')
    expect(onMessage.callCount).toBe(4)
    expect(onMessage.firstCall.lastArg).toMatchObject({
      data: 'Counter is at 50001',
      event: 'counter',
      id: '50001',
    })
    expect(onMessage.lastCall.lastArg).toMatchObject({
      data: 'Counter is at 50004',
      event: 'counter',
      id: '50004',
    })

    await deferClose(es)
  })

  test('will close stream on HTTP 204', async () => {
    const onMessage = getCallCounter()
    const onDisconnect = getCallCounter()
    const es = createEventSource({
      url: `${baseUrl}:${port}/end-after-one`,
      fetch,
      onMessage,
      onDisconnect,
    })

    // First disconnect, then reconnect and given a 204
    await onDisconnect.waitForCallCount(2)

    // Only the first connect should have given a message
    await onMessage.waitForCallCount(1)

    expect(es.lastEventId).toBe('prct-100')
    expect(es.readyState, 'readyState').toBe(CLOSED) // CLOSED
    expect(onMessage.callCount).toBe(1)
    expect(onMessage.lastCall.lastArg).toMatchObject({
      data: '100%',
      event: 'progress',
      id: 'prct-100',
    })

    await deferClose(es)
  })

  test('can send plain-text string data as POST request with headers', async () => {
    const onMessage = getCallCounter()
    const es = createEventSource({
      url: new URL(`${baseUrl}:${port}/debug`),
      method: 'POST',
      body: 'Blåbærsyltetøy, rømme og brunost på vaffel',
      headers: {'Content-Type': 'text/norwegian-plain; charset=utf-8'},
      fetch,
      onMessage,
    })

    await onMessage.waitForCallCount(1)
    expect(onMessage.callCount).toBe(1)

    const lastMessage = onMessage.lastCall.lastArg
    expect(lastMessage.event).toBe('debug')

    const data = JSON.parse(lastMessage.data)
    expect(data.method).toBe('POST')
    expect(data.bodyHash).toBe('5f4e50479bfc5ccdb6f865cc3341245dde9e81aa2f36b0c80e3fcbcfbeccaeda')
    expect(data.headers).toMatchObject({'content-type': 'text/norwegian-plain; charset=utf-8'})

    await deferClose(es)
  })

  test('throws if `url` is not a string/url', () => {
    const onMessage = getCallCounter()
    expect(() => {
      const es = createEventSource({
        // @ts-expect-error Should be a string
        url: 123,
        fetch,
        onMessage,
      })

      es.close()
    }).toThrowError(/Invalid URL provided/)

    expect(onMessage.callCount).toBe(0)
  })

  test('throws if `initialLastEventId` is not a string', () => {
    const onMessage = getCallCounter()
    expect(() => {
      const es = createEventSource({
        url: `${baseUrl}:${port}/`,
        fetch,
        onMessage,
        // @ts-expect-error Should be a string
        initialLastEventId: 123,
      })

      es.close()
    }).toThrowError(/Invalid initialLastEventId provided - must be string or undefined/)

    expect(onMessage.callCount).toBe(0)
  })

  test('can request cross-origin', async () => {
    const hostUrl = new URL(`${baseUrl}:${port}/cors`)
    const url = new URL(hostUrl)
    url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost'

    const onMessage = getCallCounter()
    const es = createEventSource({
      url,
      fetch,
      onMessage,
    })

    await onMessage.waitForCallCount(1)
    expect(onMessage.callCount).toBe(1)

    const lastMessage = onMessage.lastCall.lastArg
    expect(lastMessage.event).toBe('origin')

    if (environment === 'browser') {
      expect(lastMessage.data).toBe(hostUrl.origin)
    } else {
      expect(lastMessage.data).toBe('<none>')
    }

    await deferClose(es)
  })

  browserTest(
    'can use the `credentials` option to control cookies being sent/not sent',
    async () => {
      // Ideally this would be done through playwright, but can't get it working,
      // so let's just fire off a request that sets the cookies for now
      const {cookiesWritten} = await globalThis.fetch('/set-cookie').then((res) => res.json())
      expect(cookiesWritten).toBe(true)

      let es = createEventSource({url: '/authed', fetch, credentials: 'include'})
      for await (const event of es) {
        expect(event.event).toBe('authInfo')
        expect(JSON.parse(event.data)).toMatchObject({cookies: 'someSession=someValue'})
        break
      }

      await deferClose(es)

      es = createEventSource({url: '/authed', fetch, credentials: 'omit'})
      for await (const event of es) {
        expect(event.event).toBe('authInfo')
        expect(JSON.parse(event.data)).toMatchObject({cookies: ''})
        break
      }
    },
  )

  return runner
}
