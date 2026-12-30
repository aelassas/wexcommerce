import { Request, Response } from 'express'
import Stripe from 'stripe'
import mongoose from 'mongoose'
import i18n from '../lang/i18n'
import * as logger from '../utils/logger'
import * as wexcommerceTypes from ':wexcommerce-types'
import * as env from '../config/env.config'
import * as helper from '../utils/helper'
import OrderItem from '../models/OrderItem'
import Order from '../models/Order'
import User from '../models/User'
import Product from '../models/Product'
import Setting from '../models/Setting'
import PaymentType from '../models/PaymentType'
import DeliveryType from '../models/DeliveryType'
import * as orderController from './orderController'

/**
 * Resolve the server-side payment amount for a given order or order items.
 *
 * @async
 * @param {wexcommerceTypes.CreatePaymentPayload} payload 
 * @returns {Promise<number>} 
 */
const resolveServerPaymentAmount = async (payload: wexcommerceTypes.CreatePaymentPayload): Promise<number> => {
  if (payload.orderId) {
    if (!helper.isValidObjectId(payload.orderId)) {
      throw new Error('Order id not valid')
    }
    const order = await Order.findById(payload.orderId)
    if (!order) {
      throw new Error(`Order ${payload.orderId} not found`)
    }
    return order.total
  }

  return orderController.calculateOrderTotal(payload.orderItems, payload.deliveryType)
}

/**
 * Create Checkout Session.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const createCheckoutSession = async (req: Request, res: Response) => {
  try {
    const stripeAPI = (await import('../payment/stripe.js')).default
    const payload: wexcommerceTypes.CreatePaymentPayload = req.body
    const {
      locale,
      receiptEmail,
      name,
      description,
      customerName,
    } = payload

    const serverAmount = await resolveServerPaymentAmount(payload)
    const currency = env.BASE_CURRENCY.toLowerCase()

    //
    // 1. Create the customer if he does not already exist
    //
    const customers = await stripeAPI.customers.list({ email: receiptEmail })

    let customer: Stripe.Customer
    if (customers.data.length === 0) {
      customer = await stripeAPI.customers.create({
        email: receiptEmail,
        name: customerName,
      })
    } else {
      [customer] = customers.data
    }

    //
    // 2. Create checkout session
    //
    const expireAt = Math.floor((Date.now() / 1000) + env.STRIPE_SESSION_EXPIRE_AT)

    const session = await stripeAPI.checkout.sessions.create({
      ui_mode: 'embedded_page',
      line_items: [
        {
          price_data: {
            product_data: {
              name,
            },
            unit_amount: helper.toCents(serverAmount),
            currency,
          },
          quantity: 1,
        },
      ],
      mode: 'payment',
      return_url: `${helper.trimEnd(env.FRONTEND_HOST, '/')}/checkout-session?sessionId={CHECKOUT_SESSION_ID}`,
      customer: customer.id,
      locale: helper.getStripeLocale(locale),
      payment_intent_data: {
        description,
      },
      expires_at: expireAt,
    })

    const result: wexcommerceTypes.PaymentResult = {
      sessionId: session.id,
      customerId: customer.id,
      clientSecret: session.client_secret,
    }
    res.json(result)
  } catch (err) {
    logger.error(`[stripe.createCheckoutSession] ${i18n.t('ERROR')}`, err)
    res.status(400).send(i18n.t('ERROR') + err)
  }
}

/**
 * Check Checkout Session and update order if the payment succeeded.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const checkCheckoutSession = async (req: Request, res: Response) => {
  try {
    const stripeAPI = (await import('../payment/stripe.js')).default
    const { sessionId } = req.params

    //
    // 1. Retrieve Checkout Sesssion and Order
    //
    let session: Stripe.Checkout.Session | undefined
    try {
      session = await stripeAPI.checkout.sessions.retrieve(sessionId as string)
    } catch (err) {
      logger.error(`[stripe.checkCheckoutSession] retrieve session error: ${sessionId}`, err)
    }

    if (!session) {
      const msg = `Session ${sessionId} not found`
      logger.info(`[stripe.checkCheckoutSession] ${msg}`)
      res.status(204).send(msg)
      return
    }

    const order = await Order
      .findOne({ sessionId, expireAt: { $ne: null } })
      .populate<{ orderItems: env.OrderItem[] }>({
        path: 'orderItems',
        // populate: {
        //   path: 'product',
        //   model: 'Product',
        // },
      })

    if (!order) {
      const msg = `Order with sessionId ${sessionId} not found`
      logger.info(`[stripe.checkCheckoutSession] ${msg}`)
      res.status(204).send(msg)
      return
    }

    //
    // 2. Update Order if the payment succeeded
    // (Set OrderStatus to Paid and remove expireAt TTL index)
    //
    if (session.payment_status === 'paid') {
      const expectedAmountCents = helper.toCents(order.total)

      if (session.currency?.toLowerCase() !== env.BASE_CURRENCY.toLowerCase()) {
        const message = `Payment currency mismatch: expected ${env.BASE_CURRENCY}, got ${session.currency}`
        logger.error(`[stripe.checkCheckoutSession] ${message}`)
        res.status(400).send(message)
        return
      }

      if (session.amount_total !== expectedAmountCents) {
        const message = `Payment amount mismatch: expected ${expectedAmountCents}, got ${session.amount_total}`
        logger.error(`[stripe.checkCheckoutSession] ${message}`)
        res.status(400).send(message)
        return
      }

      // One Stripe payment pays for one order. paymentIntentId has a unique index,
      // so two simultaneous requests cannot both save it.
      const paymentIntent = session.payment_intent
      const paymentIntentId = typeof paymentIntent === 'string' ? paymentIntent : paymentIntent?.id
      if (paymentIntentId && await Order.exists({ _id: { $ne: order._id }, paymentIntentId })) {
        logger.error(`[stripe.checkCheckoutSession] Payment ${paymentIntentId} has already been used`)
        res.status(400).send('This payment has already been used')
        return
      }
      order.paymentIntentId = paymentIntentId

      // Check settings
      const settings = await Setting.findOne({})
      if (!settings) {
        throw new Error('Settings not found')
      }

      // Update order items
      for (const oi of order.orderItems) {
        const orderItem = await OrderItem.findById(oi._id.toString())
        orderItem!.expireAt = undefined
        await orderItem!.save()
      }
      order.expireAt = undefined
      order.status = wexcommerceTypes.OrderStatus.Paid
      await order.save()

      // Update product quantity
      for (const orderItem of order.orderItems) {
        const product = await Product.findById(orderItem.product)
        if (!product) {
          throw new Error(`Product ${orderItem.product} not found`)
        }
        product.quantity -= orderItem.quantity
        if (product.quantity <= 0) {
          product.soldOut = true
          product.quantity = 0
        }
        await product.save()
        orderItem.product = product
      }

      const user = await User.findById(order.user)
      if (!user) {
        throw new Error(`User ${order.user} not found`)
      }

      user.expireAt = undefined
      await user.save()

      // The session is paid and the order is saved as paid: a failing email or
      // notification is logged and does not turn the paid session into an error
      try {
        // Send confirmation email
        const paymentType = (await PaymentType.findById(order.paymentType))!.name
        const deliveryType = (await DeliveryType.findById(order.deliveryType))!.name
        await orderController.confirm(user, order, order.orderItems, settings, paymentType, deliveryType)

        // Notify admin
        // const admin = !!env.ADMIN_EMAIL && (await User.findOne({ email: env.ADMIN_EMAIL, type: wexcommerceTypes.UserType.Admin }))
        // if (admin) {
        //   await orderController.notify(env.ADMIN_EMAIL, order, user, settings)
        // }
        await orderController.notify(env.ADMIN_EMAIL, order, user, settings)
      } catch (notifyErr) {
        logger.error(`[stripe.checkCheckoutSession] Order ${order._id.toString()} paid, but sending emails or notifications failed`, notifyErr)
      }

      res.sendStatus(200)
      return
    }

    //
    // 3. Delete Order if the payment didn't succeed
    //
    await order.deleteOne()
    res.status(400).send(session.payment_status)
  } catch (err) {
    if (err instanceof mongoose.mongo.MongoServerError && err.code === 11000) {
      res.status(400).send('This payment has already been used')
      return
    }
    logger.error(`[stripe.checkCheckoutSession] ${i18n.t('ERROR')}`, err)
    res.status(400).send(i18n.t('ERROR') + err)
  }
}

/**
 * Create Payment Intent.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const createPaymentIntent = async (req: Request, res: Response) => {
  try {
    const stripeAPI = (await import('../payment/stripe.js')).default
    const payload: wexcommerceTypes.CreatePaymentPayload = req.body
    const {
      receiptEmail,
      description,
      customerName,
    } = payload

    const serverAmount = await resolveServerPaymentAmount(payload)
    const currency = env.BASE_CURRENCY.toLowerCase()

    //
    // 1. Create the customer if he does not already exist
    //
    const customers = await stripeAPI.customers.list({ email: receiptEmail })

    let customer: Stripe.Customer
    if (customers.data.length === 0) {
      customer = await stripeAPI.customers.create({
        email: receiptEmail,
        name: customerName,
      })
    } else {
      [customer] = customers.data
    }

    //
    // 2. Create payment intent
    //
    const paymentIntent = await stripeAPI.paymentIntents.create({
      amount: helper.toCents(serverAmount),
      currency,
      receipt_email: receiptEmail,
      description,
      customer: customer.id,
      automatic_payment_methods: {
        enabled: true,
        allow_redirects: 'never',
      },
    })

    //
    // 3. Send result
    //
    const result: wexcommerceTypes.PaymentResult = {
      paymentIntentId: paymentIntent.id,
      customerId: customer.id,
      clientSecret: paymentIntent.client_secret,
    }
    res.status(200).json(result)
  } catch (err) {
    logger.error(`[stripe.createPaymentIntent] ${i18n.t('ERROR')}`, err)
    res.status(400).send(i18n.t('ERROR') + err)
  }
}
