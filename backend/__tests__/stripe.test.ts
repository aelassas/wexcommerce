import 'dotenv/config'
import { jest } from '@jest/globals'
import request from 'supertest'
import { nanoid } from 'nanoid'
import * as wexcommerceTypes from ':wexcommerce-types'
import app from '../src/app'
import * as databaseHelper from '../src/utils/databaseHelper'
import * as testHelper from './testHelper'
import * as env from '../src/config/env.config'
import Order from '../src/models/Order'
import OrderItem from '../src/models/OrderItem'
import Product from '../src/models/Product'
import User from '../src/models/User'
import DeliveryType from '../src/models/DeliveryType'
import PaymentType from '../src/models/PaymentType'
import Notification from '../src/models/Notification'
import NotificationCounter from '../src/models/NotificationCounter'

//
// Connecting and initializing the database before running the test suite
//
beforeAll(async () => {
  testHelper.initializeLogger()

  await databaseHelper.connect(env.DB_URI, false, false)
})

//
// Closing and cleaning the database connection after running the test suite
//
afterAll(async () => {
  await databaseHelper.close()
})

describe('POST /api/create-checkout-session', () => {
  it('should create checkout session', async () => {
    const product = new Product({
      name: 'Stripe Checkout Test Product',
      description: 'Description',
      categories: [testHelper.GetRandromObjectIdAsString()],
      price: 100,
      quantity: 5,
    })
    await product.save()
    const deliveryType = await DeliveryType.findOne({ name: wexcommerceTypes.DeliveryType.Shipping })
    expect(deliveryType).not.toBeNull()
    const expectedCents = Math.round((product.price * 2 + Number(deliveryType!.price)) * 100)

    let receiptEmail = testHelper.GetRandomEmail()
    const payload: wexcommerceTypes.CreatePaymentPayload = {
      amount: 0.5, // Client sends manipulated minimum amount; server computes 100 * 2 + deliveryType.price
      currency: env.BASE_CURRENCY.toLowerCase(),
      receiptEmail,
      customerName: 'John Doe',
      locale: 'en',
      name: 'BMW X1',
      description: 'wexCommerce Testing Service',
      orderItems: [{ product: product._id.toString(), quantity: 2 }],
      deliveryType: deliveryType!._id.toString(),
    }

    try {
      const mockSessionCreate = jest.fn(() =>
        Promise.resolve({
          id: 'cs_test_123',
          status: 'open',
          url: 'https://mocked-stripe-session.com',
          client_secret: nanoid(),
        })
      )

      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.resolve({
                data: [{ id: 'cus_123', email: receiptEmail }],
              })
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          checkout: {
            sessions: {
              create: mockSessionCreate,
            },
          },
        },
      }))
      let stripeAPI = (await import('../src/payment/stripe.js')).default

      let session = await stripeAPI.checkout.sessions.create({})

      expect(session.id).toBe('cs_test_123')
      expect(stripeAPI.checkout.sessions.create).toHaveBeenCalled()
      mockSessionCreate.mockClear()

      // test success (create checkout session with existing customer and server-calculated amount)
      let res = await request(app)
        .post('/api/create-checkout-session')
        .send(payload)
      expect(res.statusCode).toBe(200)
      expect(res.body.sessionId).not.toBeNull()
      expect(res.body.customerId).not.toBeNull()
      expect(mockSessionCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({
                unit_amount: expectedCents,
                currency: env.BASE_CURRENCY.toLowerCase(),
              }),
              quantity: 1,
            }),
          ],
        })
      )

      // test success (create checkout session using existing orderId)
      const existingOrder = new Order({
        user: testHelper.GetRandromObjectId(),
        deliveryType: deliveryType!._id,
        paymentType: testHelper.GetRandromObjectId(),
        total: 150,
        status: wexcommerceTypes.OrderStatus.Pending,
      })
      await existingOrder.save()
      mockSessionCreate.mockClear()

      res = await request(app)
        .post('/api/create-checkout-session')
        .send({
          ...payload,
          amount: 0.5,
          orderId: existingOrder._id.toString(),
          orderItems: undefined,
          deliveryType: undefined,
        })
      expect(res.statusCode).toBe(200)
      expect(mockSessionCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          line_items: [
            expect.objectContaining({
              price_data: expect.objectContaining({
                unit_amount: 15000,
              }),
            }),
          ],
        })
      )
      await existingOrder.deleteOne()

      // test success (create new customer)
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.resolve({
                data: [],
              })
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          checkout: {
            sessions: {
              create: jest.fn(() =>
                Promise.resolve({
                  id: 'cs_test_123',
                  status: 'open',
                  url: 'https://mocked-stripe-session.com',
                  client_secret: nanoid(),
                })
              ),
            },
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default

      session = await stripeAPI.checkout.sessions.create({})

      expect(session.id).toBe('cs_test_123')
      expect(stripeAPI.checkout.sessions.create).toHaveBeenCalled()

      receiptEmail = testHelper.GetRandomEmail()
      res = await request(app)
        .post('/api/create-checkout-session')
        .send(payload)
      expect(res.statusCode).toBe(200)
      expect(res.body.sessionId).not.toBeNull()
      expect(res.body.customerId).not.toBeNull()

      // test failure (missing orderItems and orderId)
      res = await request(app)
        .post('/api/create-checkout-session')
        .send({
          ...payload,
          orderItems: undefined,
          deliveryType: undefined,
        })
      expect(res.statusCode).toBe(400)

      // test failure (create checkout sessions failure)
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.reject(new Error('Stripe error'))
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          checkout: {
            sessions: {
              create: jest.fn(() =>
                Promise.resolve({
                  id: 'cs_test_123',
                  status: 'open',
                  url: 'https://mocked-stripe-session.com',
                  client_secret: nanoid(),
                })
              ),
            },
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default
      payload.receiptEmail = 'xxxxxxxxxxxxxxx'
      res = await request(app)
        .post('/api/create-checkout-session')
        .send(payload)
      expect(res.statusCode).toBe(400)
      expect(res.body).toStrictEqual({})
    } finally {
      await product.deleteOne()
    }
  })
})

describe('POST /api/check-checkout-session/:sessionId', () => {
  it('should check checkout session', async () => {
    const baseCurrency = env.BASE_CURRENCY.toLowerCase()

    // test failure (checkout session does not exist)
    let res = await request(app)
      .post('/api/check-checkout-session/xxxxxxxxxx')
    expect(res.statusCode).toBe(204)

    // test failure (checkout session exists but order does not exist)
    const sessionId = nanoid()
    res = await request(app)
      .post(`/api/check-checkout-session/${sessionId}`)
    expect(res.statusCode).toBe(204)

    const expireAt = new Date()
    expireAt.setSeconds(expireAt.getSeconds() + env.ORDER_EXPIRE_AT)

    const user = new User({
      fullName: 'user',
      email: testHelper.GetRandomEmail(),
      language: testHelper.LANGUAGE,
      type: wexcommerceTypes.UserType.User,
    })
    await user.save()

    const product = new Product({
      name: 'Product 1',
      description: 'Description',
      categories: [testHelper.GetRandromObjectIdAsString()],
      price: 10,
      quantity: 2,
    })
    await product.save()

    const orderItem = new OrderItem({ product: product._id.toString(), quantity: 1 })
    await orderItem.save()

    const orderItemProductMissing = new OrderItem({ product: testHelper.GetRandromObjectId(), quantity: 1 })
    await orderItemProductMissing.save()

    const deliveryType = (await DeliveryType.findOne({ name: wexcommerceTypes.DeliveryType.Shipping }))?._id
    const paymentType = (await PaymentType.findOne({ name: wexcommerceTypes.PaymentType.CreditCard }))?._id

    let order = new Order({
      user: user._id.toString(),
      deliveryType,
      paymentType,
      total: 312,
      status: wexcommerceTypes.OrderStatus.Pending,
      orderItems: [orderItem._id.toString()],
      expireAt,
      sessionId,
    })
    let order2: typeof order | undefined
    let order3: typeof order | undefined
    try {
      await order.save()

      // test success
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.resolve({ payment_status: 'paid', amount_total: 31200, currency: baseCurrency })),
            },
          },
        },
      }))

      let stripeAPI = (await import('../src/payment/stripe.js')).default

      await expect(stripeAPI.checkout.sessions.retrieve('123')).resolves.toStrictEqual({ payment_status: 'paid', amount_total: 31200, currency: baseCurrency })
      expect(stripeAPI.checkout.sessions.retrieve).toHaveBeenCalledWith('123')

      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(200)
      await testHelper.deleteNotifications(order._id.toString())

      // test failure (amount mismatch)
      await order.deleteOne()
      order = new Order({
        user: user._id.toString(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItem._id.toString()],
        expireAt,
        sessionId,
      })
      await order.save()
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.resolve({ payment_status: 'paid', amount_total: 1000, currency: baseCurrency })),
            },
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(400)
      expect(res.text).toContain('Payment amount mismatch')
      let unconfirmedOrder = await Order.findById(order._id)
      expect(unconfirmedOrder?.status).not.toBe(wexcommerceTypes.OrderStatus.Paid)

      // test failure (currency mismatch)
      const invalidCurrency = baseCurrency === 'usd' ? 'eur' : 'usd'
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.resolve({ payment_status: 'paid', amount_total: 31200, currency: invalidCurrency })),
            },
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(400)
      expect(res.text).toContain('Payment currency mismatch')
      unconfirmedOrder = await Order.findById(order._id)
      expect(unconfirmedOrder?.status).not.toBe(wexcommerceTypes.OrderStatus.Paid)

      // test failure (settings not found)
      await order.deleteOne()
      order = new Order({
        user: user._id.toString(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItem._id.toString()],
        expireAt,
        sessionId,
      })
      await order.save()

      await jest.isolateModulesAsync(async () => {
        const Setting = (await import('../src/models/Setting.js')).default
        jest.spyOn(Setting, 'findOne').mockResolvedValue(null)
        const env = await import('../src/config/env.config.js')
        const newApp = (await import('../src/app.js')).default
        const dbh = await import('../src/utils/databaseHelper.js')
        await dbh.connect(env.DB_URI, false, false)
        const res = await request(newApp)
          .post(`/api/check-checkout-session/${sessionId}`)
        expect(res.statusCode).toBe(400)
        dbh.close()
      })

      jest.restoreAllMocks()
      jest.resetModules()

      // test failure (order not found)
      res = await request(app)
        .post(`/api/check-checkout-session/${nanoid()}`)
      expect(res.statusCode).toBe(204)

      // test failure (stripe order error)
      await order.deleteOne()
      order = new Order({
        user: user._id.toString(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItem._id.toString()],
        expireAt,
        sessionId,
      })
      await order.save()
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.reject(new Error('Simulated error'))),
            },
          },
        },
      }))

      stripeAPI = (await import('../src/payment/stripe.js')).default

      await expect(stripeAPI.checkout.sessions.retrieve('123')).rejects.toThrow('Simulated error')
      expect(stripeAPI.checkout.sessions.retrieve).toHaveBeenCalledWith('123')

      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(204)
      jest.resetModules()

      // test failure (order exists, stripe order does not)
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(204)

      // test failure (payment canceled)
      // res = await request(app)
      //   .post('/api/create-checkout-session')
      //   .send(payload)
      // expect(res.statusCode).toBe(200)
      // const { sessionId: sessionId2 } = res.body
      const sessionId2 = nanoid()
      order2 = new Order({
        user: user._id.toString(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItem._id.toString()],
        expireAt,
        sessionId: sessionId2,
      })
      await order2.save()
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.resolve({ payment_status: 'canceled' })),
            },
          },
        },
      }))

      stripeAPI = (await import('../src/payment/stripe.js')).default

      await expect(stripeAPI.checkout.sessions.retrieve('123')).resolves.toStrictEqual({ payment_status: 'canceled' })
      expect(stripeAPI.checkout.sessions.retrieve).toHaveBeenCalledWith('123')

      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId2}`)
      expect(res.statusCode).toBe(400)
      const b = await Order.findById(order2._id.toString())
      expect(b).toBeFalsy()
      order2 = undefined
      jest.resetModules()

      // test failure (missing members)
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          checkout: {
            sessions: {
              retrieve: jest.fn(() => Promise.resolve({ payment_status: 'paid', amount_total: 31200, currency: baseCurrency })),
            },
          },
        },
      }))

      stripeAPI = (await import('../src/payment/stripe.js')).default

      await expect(stripeAPI.checkout.sessions.retrieve('123')).resolves.toStrictEqual({ payment_status: 'paid', amount_total: 31200, currency: baseCurrency })
      expect(stripeAPI.checkout.sessions.retrieve).toHaveBeenCalledWith('123')

      // product missing
      const sessionId3 = nanoid()
      order3 = new Order({
        user: user._id.toString(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItemProductMissing._id.toString()],
        expireAt,
        sessionId: sessionId3,
      })
      await order3.save()
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId3}`)
      expect(res.statusCode).toBe(400)

      // user missing
      await order3.deleteOne()
      order3 = new Order({
        user: testHelper.GetRandromObjectId(),
        deliveryType,
        paymentType,
        total: 312,
        status: wexcommerceTypes.OrderStatus.Pending,
        orderItems: [orderItem._id.toString()],
        expireAt,
        sessionId: sessionId3,
      })
      await order3.save()
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId3}`)
      expect(res.statusCode).toBe(400)

      jest.resetModules()
    } catch (err) {
      console.error(err)
      throw new Error(`Error during /api/check-checkout-session/: ${err}`)
    } finally {
      await orderItem.deleteOne()
      await orderItemProductMissing.deleteOne()
      await order.deleteOne()
      if (order2) {
        await order2.deleteOne()
      }
      if (order3) {
        await order3.deleteOne()
      }
      await product.deleteOne()
      await user.deleteOne()
      await Notification.deleteMany({ user: user._id.toString() })
      await NotificationCounter.deleteMany({ user: user._id.toString() })
    }

    // test failure (lost db connection)
    try {
      databaseHelper.close()
      res = await request(app)
        .post(`/api/check-checkout-session/${sessionId}`)
      expect(res.statusCode).toBe(400)
    } catch (err) {
      console.error(err)
    } finally {
      const dbRes = await databaseHelper.connect(env.DB_URI, false, false)
      expect(dbRes).toBeTruthy()
    }
  })
})

it('should reject reusing a paid checkout session payment intent for another order', async () => {
  const baseCurrency = env.BASE_CURRENCY.toLowerCase()
  const sessionId = nanoid()
  const paymentIntentId = `pi_${nanoid()}`
  const expireAt = new Date()
  expireAt.setSeconds(expireAt.getSeconds() + env.ORDER_EXPIRE_AT)

  const user = new User({
    fullName: 'replay user',
    email: testHelper.GetRandomEmail(),
    language: testHelper.LANGUAGE,
    type: wexcommerceTypes.UserType.User,
  })
  await user.save()

  const product = new Product({
    name: 'Replay Test Product',
    description: 'Description',
    categories: [testHelper.GetRandromObjectIdAsString()],
    price: 300,
    quantity: 5,
  })
  await product.save()

  const orderItem1 = new OrderItem({ product: product._id.toString(), quantity: 1 })
  await orderItem1.save()
  const orderItem2 = new OrderItem({ product: product._id.toString(), quantity: 1 })
  await orderItem2.save()

  const deliveryType = (await DeliveryType.findOne({ name: wexcommerceTypes.DeliveryType.Shipping }))?._id
  const paymentType = (await PaymentType.findOne({ name: wexcommerceTypes.PaymentType.CreditCard }))?._id

  const firstOrder = new Order({
    user: user._id.toString(),
    deliveryType,
    paymentType,
    total: 300,
    status: wexcommerceTypes.OrderStatus.Pending,
    orderItems: [orderItem1._id.toString()],
    expireAt,
    sessionId,
  })
  await firstOrder.save()

  const secondOrder = new Order({
    user: user._id.toString(),
    deliveryType,
    paymentType,
    total: 300,
    status: wexcommerceTypes.OrderStatus.Pending,
    orderItems: [orderItem2._id.toString()],
    expireAt,
    sessionId,
  })
  await secondOrder.save()

  try {
    jest.resetModules()
    await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
      default: {
        checkout: {
          sessions: {
            retrieve: jest.fn(() => Promise.resolve({
              payment_status: 'paid',
              amount_total: 30000,
              currency: baseCurrency,
              payment_intent: paymentIntentId,
            })),
          },
        },
      },
    }))

    // First order succeeds and binds paymentIntentId
    const firstRes = await request(app).post(`/api/check-checkout-session/${sessionId}`)
    expect(firstRes.statusCode).toBe(200)
    const savedFirst = await Order.findById(firstOrder._id)
    expect(savedFirst?.status).toBe(wexcommerceTypes.OrderStatus.Paid)
    expect(savedFirst?.paymentIntentId).toBe(paymentIntentId)

    // Second order using the same session/payment_intent is rejected
    const secondRes = await request(app).post(`/api/check-checkout-session/${sessionId}`)
    expect(secondRes.statusCode).toBe(400)
    expect(secondRes.text).toContain('already been used')
    const savedSecond = await Order.findById(secondOrder._id)
    expect(savedSecond?.status).toBe(wexcommerceTypes.OrderStatus.Pending)
  } finally {
    await testHelper.deleteNotifications(firstOrder._id.toString())
    await Order.deleteMany({ _id: { $in: [firstOrder._id, secondOrder._id] } })
    await OrderItem.deleteMany({ _id: { $in: [orderItem1._id, orderItem2._id] } })
    await product.deleteOne()
    await user.deleteOne()
    await Notification.deleteMany({ user: user._id.toString() })
    await NotificationCounter.deleteMany({ user: user._id.toString() })
    jest.resetModules()
  }
})

describe('POST /api/create-payment-intent', () => {
  it('should create payment intents', async () => {
    const product = new Product({
      name: 'Stripe PaymentIntent Test Product',
      description: 'Description',
      categories: [testHelper.GetRandromObjectIdAsString()],
      price: 100,
      quantity: 5,
    })
    await product.save()
    const deliveryType = await DeliveryType.findOne({ name: wexcommerceTypes.DeliveryType.Shipping })
    expect(deliveryType).not.toBeNull()
    const expectedCents = Math.round((product.price * 2 + Number(deliveryType!.price)) * 100)

    try {
      const mockPaymentIntentCreate = jest.fn(() =>
        Promise.resolve({
          id: 'pi_123456',
          status: 'succeeded',
          clientSecret: nanoid(),
        })
      )

      jest.resetModules()
      const receiptEmail = testHelper.GetRandomEmail()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.resolve({
                data: [{ id: 'cus_123', email: receiptEmail }],
              })
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          paymentIntents: {
            create: mockPaymentIntentCreate,
          },
        },
      }))
      let stripeAPI = (await import('../src/payment/stripe.js')).default

      let customer = await stripeAPI.customers.create({
        email: 'new@example.com',
        name: 'John Doe',
      })

      expect(customer.id).toBe('cus_new_456')
      expect(stripeAPI.customers.create).toHaveBeenCalled()
      mockPaymentIntentCreate.mockClear()

      //
      // Test create payment intent with existing user and server-calculated amount
      //
      const payload: wexcommerceTypes.CreatePaymentPayload = {
        amount: 0.5, // Client sends manipulated minimum amount; server computes 100 * 2 + deliveryType.price
        currency: env.BASE_CURRENCY.toLowerCase(),
        receiptEmail,
        customerName: 'John Doe',
        locale: 'en',
        name: 'wexCommerce Testing Service',
        description: '',
        orderItems: [{ product: product._id.toString(), quantity: 2 }],
        deliveryType: deliveryType!._id.toString(),
      }
      let res = await request(app)
        .post('/api/create-payment-intent')
        .send(payload)
      expect(res.statusCode).toBe(200)
      expect(res.body.paymentIntentId).not.toBeNull()
      expect(res.body.customerId).not.toBeNull()
      expect(mockPaymentIntentCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: expectedCents,
          currency: env.BASE_CURRENCY.toLowerCase(),
        })
      )

      //
      // Test create payment intent with existing user (second call)
      //
      res = await request(app)
        .post('/api/create-payment-intent')
        .send(payload)
      expect(res.statusCode).toBe(200)
      expect(res.body.paymentIntentId).not.toBeNull()
      expect(res.body.customerId).not.toBeNull()

      //
      // Test success (create user)
      //
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.resolve({
                data: [],
              })
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          paymentIntents: {
            create: jest.fn(() =>
              Promise.resolve({
                id: 'pi_123456',
                status: 'succeeded',
                clientSecret: nanoid(),
              })
            ),
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default

      customer = await stripeAPI.customers.create({
        email: 'new@example.com',
        name: 'John Doe',
      })

      expect(customer.id).toBe('cus_new_456')
      expect(stripeAPI.customers.create).toHaveBeenCalled()
      res = await request(app)
        .post('/api/create-payment-intent')
        .send(payload)
      expect(res.statusCode).toBe(200)
      expect(res.body.paymentIntentId).not.toBeNull()
      expect(res.body.customerId).not.toBeNull()

      //
      // Test failure (missing orderItems and orderId)
      //
      res = await request(app)
        .post('/api/create-payment-intent')
        .send({
          ...payload,
          orderItems: undefined,
          deliveryType: undefined,
        })
      expect(res.statusCode).toBe(400)

      //
      // Test create payment intent failure
      //
      jest.resetModules()
      await jest.unstable_mockModule('../src/payment/stripe.js', () => ({
        default: {
          customers: {
            list: jest.fn(() =>
              Promise.reject(new Error('Stripe Error'))
            ),
            create: jest.fn(() =>
              Promise.resolve({
                id: 'cus_new_456',
                email: 'new@example.com',
                name: 'John Doe',
              })
            ),
          },
          paymentIntents: {
            create: jest.fn(() =>
              Promise.resolve({
                id: 'pi_123456',
                status: 'succeeded',
                clientSecret: nanoid(),
              })
            ),
          },
        },
      }))
      stripeAPI = (await import('../src/payment/stripe.js')).default

      payload.receiptEmail = 'xxxxxxxxxxxxxxx'
      res = await request(app)
        .post('/api/create-payment-intent')
        .send(payload)
      expect(res.statusCode).toBe(400)
      expect(res.body).toStrictEqual({})
    } finally {
      await product.deleteOne()
    }
  })
})
