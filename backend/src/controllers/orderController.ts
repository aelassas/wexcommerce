import mongoose, { Expression } from 'mongoose'
import { Request, Response } from 'express'
import escapeStringRegexp from 'escape-string-regexp'
import * as wexcommerceTypes from ':wexcommerce-types'
import * as logger from '../utils/logger'
import i18n from '../lang/i18n'
import * as env from '../config/env.config'
import User from '../models/User'
import Token from '../models/Token'
import Product from '../models/Product'
import Order from '../models/Order'
import OrderItem from '../models/OrderItem'
import Notification from '../models/Notification'
import NotificationCounter from '../models/NotificationCounter'
import Setting from '../models/Setting'
import PaymentType from '../models/PaymentType'
import DeliveryType from '../models/DeliveryType'
import * as helper from '../utils/helper'
import * as mailHelper from '../utils/mailHelper'
import stripeAPI from '../payment/stripe'

/**
 * Confirm checkout.
 *
 * @async
 * @param {env.User} _user
 * @param {env.Order} __order
 * @param {env.OrderItem[]} orderItems
 * @param {env.Setting} settings
 * @param {wexcommerceTypes.PaymentType} paymentType
 * @param {wexcommerceTypes.DeliveryType} deliveryType
 * @returns {*}
 */
export const confirm = async (_user: env.User, __order: env.Order, orderItems: env.OrderItem[], settings: env.Setting, paymentType: wexcommerceTypes.PaymentType, deliveryType: wexcommerceTypes.DeliveryType) => {
  i18n.locale = settings.language
  const mailOptions = {
    from: env.SMTP_FROM,
    to: _user.email,
    subject: i18n.t('ORDER_CONFIRMED_PART_1') + __order._id + i18n.t('ORDER_CONFIRMED_PART_2'),
    html: `<p>${i18n.t('HELLO')}${_user.fullName},<br><br>${i18n.t('ORDER_CONFIRMED_PART_1')}${__order._id}${i18n.t('ORDER_CONFIRMED_PART_2')}<br><br>
    ${orderItems.map((orderItem) => (
      `<b>${i18n.t('PRODUCT')}</b> ${(orderItem.product as env.Product).name}<br>`
      + `<b>${i18n.t('QUANTITY')}</b> ${orderItem.quantity}<br>`
      + `<b>${i18n.t('PRICE')}</b> ${helper.formatPrice((orderItem.product as env.Product).price, settings.currency, settings.language)} <br>`
    )).join('<br>')

      }<br><b>${i18n.t('TOTAL')}</b> ${helper.formatPrice(__order.total, settings.currency, settings.language)}<br><br>`

      + `<b>${i18n.t('PAYMENT_TYPE')}</b> ${paymentType === wexcommerceTypes.PaymentType.CreditCard ? i18n.t('CREDIT_CARD')
        : paymentType === wexcommerceTypes.PaymentType.Cod ? i18n.t('COD')
          : paymentType === wexcommerceTypes.PaymentType.WireTransfer ? i18n.t('WIRE_TRANSFER')
            : ''}<br><br>`

      + `<b>${i18n.t('DELIVERY_TYPE')}</b> ${deliveryType === wexcommerceTypes.DeliveryType.Shipping ? i18n.t('SHIPPING')
        : deliveryType === wexcommerceTypes.DeliveryType.Withdrawal ? i18n.t('WITHDRAWAL')
          : ''}<br><br>${paymentType === wexcommerceTypes.PaymentType.WireTransfer ? (
            `${i18n.t('WIRE_TRANSFER_PART_1')}<br><br>`
            + `<b>${i18n.t('BANK_NAME')}</b> ${settings.bankName}<br>`
            + `<b>${i18n.t('ACCOUNT_HOLDER')}</b> ${settings.accountHolder}<br>`
            + `<b>${i18n.t('RIB')}</b> ${settings.rib}<br>`
            + `<b>${i18n.t('IBAN')}</b> ${settings.iban}<br><br>`
          ) : ''

      }${i18n.t('ORDER_CONFIRMED_PART_3')}<br><br>${helper.joinURL(env.FRONTEND_HOST, 'orders')
      }?o=${encodeURIComponent(__order._id.toString())
      }<br><br>${i18n.t('REGARDS')}<br>`
      + '</p>',
  }
  await mailHelper.sendMail(mailOptions)
}

/**
 * Notify admin.
 *
 * @async
 * @param {env.User} admin
 * @param {env.Order} __order
 * @param {env.User} _user
 * @param {env.Setting} settings
 * @returns {*}
 */
export const notify = async (adminEmail: string, __order: env.Order, _user: env.User, settings: env.Setting) => {
  if (!adminEmail) {
    return
  }
  i18n.locale = settings.language
  // admin email
  const mailOptions = {
    from: env.SMTP_FROM,
    to: adminEmail,
    subject: `${i18n.t('NEW_ORDER_SUBJECT')} ${__order._id}`,
    html: `<p>${i18n.t('HELLO')}${adminEmail},<br><br>${i18n.t('NEW_ORDER_PART_1')}${__order._id}${i18n.t('NEW_ORDER_PART_2')}<br><br>${i18n.t('NEW_ORDER_PART_3')}<br><br>
    ${helper.joinURL(env.ADMIN_HOST, 'orders')}?o=${encodeURIComponent(__order._id.toString())
      }<br><br>${i18n.t('REGARDS')}<br>`
      + '</p>',
  }
  await mailHelper.sendMail(mailOptions)

  // admin notification
  const admin = await User.findOne({ email: adminEmail, type: wexcommerceTypes.UserType.Admin })
  if (admin) {
    const message = `${_user.fullName} ${i18n.t('MADE_ORDER')} ${__order._id}.`
    const notification = new Notification({ user: admin._id, message, order: __order._id })

    await notification.save()
    let counter = await NotificationCounter.findOne({ user: admin._id })
    if (counter) {
      counter.count += 1
      await counter.save()
    } else {
      counter = new NotificationCounter({ user: admin._id, count: 1 })
      await counter.save()
    }
  }
}

/**
 * Validate order items and delivery type, and compute authoritative server-side order total.
 *
 * @async
 * @param {wexcommerceTypes.OrderItem[] | undefined} orderItems
 * @param {string | undefined} deliveryTypeId
 * @returns {Promise<number>}
 */
export const calculateOrderTotal = async (
  orderItems: wexcommerceTypes.OrderItem[] | undefined,
  deliveryTypeId: string | undefined,
): Promise<number> => {
  if (!Array.isArray(orderItems) || orderItems.length === 0) {
    throw new Error('Order items are required')
  }

  if (!deliveryTypeId || !helper.isValidObjectId(deliveryTypeId)) {
    throw new Error('Delivery type id not valid')
  }

  const deliveryType = await DeliveryType.findById(deliveryTypeId)
  if (!deliveryType) {
    throw new Error(`Delivery type ${deliveryTypeId} not found`)
  }

  // Aggregate requested quantities per product to enforce stock limits accurately
  const requestedQuantities = new Map<string, number>()
  for (const item of orderItems) {
    const productId = item.product?.toString()
    if (!productId || !helper.isValidObjectId(productId)) {
      throw new Error('Product id not valid')
    }
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new Error(`Invalid quantity for product ${productId}`)
    }
    requestedQuantities.set(productId, (requestedQuantities.get(productId) || 0) + item.quantity)
  }

  let subtotal = 0
  for (const [productId, quantity] of requestedQuantities.entries()) {
    const product = await Product.findById(productId)
    if (!product) {
      throw new Error(`Product ${productId} not found`)
    }
    if (product.soldOut || product.quantity < quantity) {
      throw new Error(`Product ${productId} is sold out or has insufficient stock`)
    }
    subtotal += product.price * quantity
  }

  const total = Number.parseFloat((subtotal + Number(deliveryType.price)).toFixed(2))
  if (total <= 0) {
    throw new Error('Order total must be greater than zero')
  }

  return total
}

/**
 * Checkout.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const checkout = async (req: Request, res: Response) => {
  let __order: env.Order | undefined
  const orderItems: env.OrderItem[] = []
  try {
    let _user
    const { body }: { body: wexcommerceTypes.CheckoutPayload } = req
    const { user, order } = body

    // const admin = await User.findOne({ email: env.ADMIN_EMAIL, type: wexcommerceTypes.UserType.Admin })
    // if (!admin) {
    //   throw new Error(`Admin user ${env.ADMIN_EMAIL} not found`)
    // }

    const settings = await Setting.findOne({})
    if (!settings) {
      throw new Error('Settings not found')
    }
    i18n.locale = settings.language

    if (user) {
      _user = new User({
        fullName: user.fullName,
        email: user.email,
        phone: user.phone,
        language: user.language,
        type: wexcommerceTypes.UserType.User,
        verified: false,
        blacklisted: false,
      })
      await _user.save()

      const token = new Token({ user: _user._id.toString(), token: helper.generateToken() })
      await token.save()

      const mailOptions = {
        from: env.SMTP_FROM,
        to: _user.email,
        subject: i18n.t('ACCOUNT_ACTIVATION_SUBJECT'),
        html: `<p>${i18n.t('HELLO')}${user.fullName},<br><br>${i18n.t('ACCOUNT_ACTIVATION_LINK')}<br><br>${helper.joinURL(env.FRONTEND_HOST, 'reset-password')
          }?u=${encodeURIComponent(_user._id.toString())
          }&e=${encodeURIComponent(_user.email)
          }&t=${encodeURIComponent(token.token)
          }<br><br>${i18n.t('REGARDS')}<br>`
          + '</p>',
      }

      await mailHelper.sendMail(mailOptions)
    } else {
      _user = await User.findById(order.user)
    }

    if (!_user) {
      throw new Error('User not found')
    }

    const paymentTypeId = typeof order.paymentType === 'string' ? order.paymentType : order.paymentType?._id
    if (!paymentTypeId || !helper.isValidObjectId(paymentTypeId)) {
      throw new Error('Payment type id not valid')
    }

    const paymentTypeDoc = await PaymentType.findById(paymentTypeId)
    if (!paymentTypeDoc) {
      throw new Error(`Payment type ${paymentTypeId} not found`)
    }

    const deliveryTypeId = typeof order.deliveryType === 'string' ? order.deliveryType : order.deliveryType?._id
    const deliveryTypeDoc = deliveryTypeId && helper.isValidObjectId(deliveryTypeId)
      ? await DeliveryType.findById(deliveryTypeId)
      : null
    if (!deliveryTypeDoc) {
      throw new Error(`Delivery type ${deliveryTypeId} not found`)
    }

    const rawOrderItems = Array.isArray(order.orderItems)
      && order.orderItems.every((item): item is wexcommerceTypes.OrderItem => typeof item === 'object' && item !== null && 'product' in item)
      ? order.orderItems
      : undefined

    // Compute authoritative total server-side for all payment types (Stripe, PayPal, COD, Wire Transfer)
    const serverTotal = await calculateOrderTotal(rawOrderItems, deliveryTypeId)

    // order
    const _order: wexcommerceTypes.OrderInfo = {
      user: _user!._id.toString(),
      paymentType: paymentTypeId,
      deliveryType: deliveryTypeId,
      total: serverTotal,
      status: wexcommerceTypes.OrderStatus.Pending,
    }

    // order.orderItems
    const __orderItems: string[] = []
    for (const orderItem of rawOrderItems!) {
      const _orderItem = new OrderItem({
        product: orderItem.product,
        quantity: orderItem.quantity,
      })
      await _orderItem.save()
      await _orderItem.populate<{ product: env.Product }>('product')
      orderItems.push(_orderItem)
      __orderItems.push(_orderItem._id.toString())
    }
    _order.orderItems = __orderItems

    const paymentType = paymentTypeDoc.name
    const deliveryType = deliveryTypeDoc.name

    let paidViaPaymentIntent = false
    if (paymentType === wexcommerceTypes.PaymentType.CreditCard) {
      const { payPal, paymentIntentId, sessionId } = body

      if (!payPal && !paymentIntentId && !sessionId) {
        throw new Error('Payment intent and session missing')
      }

      if (!payPal) {
        _order.customerId = body.customerId
      }

      if (paymentIntentId) {
        const existingOrder = await Order.findOne({ paymentIntentId })
        if (existingOrder) {
          throw new Error(`Payment intent ${paymentIntentId} has already been used`)
        }

        const paymentIntent = await stripeAPI.paymentIntents.retrieve(paymentIntentId)
        if (paymentIntent.status !== 'succeeded') {
          throw new Error(`Payment failed: ${paymentIntent.status}`)
        }

        if (paymentIntent.currency?.toLowerCase() !== env.BASE_CURRENCY.toLowerCase()) {
          throw new Error(`Payment currency mismatch: expected ${env.BASE_CURRENCY}, got ${paymentIntent.currency}`)
        }

        const expectedAmountCents = helper.toCents(serverTotal)
        if (paymentIntent.amount !== expectedAmountCents) {
          throw new Error(`Payment amount mismatch: expected ${expectedAmountCents}, got ${paymentIntent.amount}`)
        }

        _order.paymentIntentId = paymentIntentId
        _order.status = wexcommerceTypes.OrderStatus.Paid
        paidViaPaymentIntent = true
      } else {
        if (body.sessionId) {
          const existingSessionOrder = await Order.exists({ sessionId: body.sessionId })
          if (existingSessionOrder) {
            throw new Error(`Checkout session ${body.sessionId} has already been used`)
          }
        }

        //
        // Orders created from checkout with Stripe/PayPal are temporary
        // and are automatically deleted if the payment checkout session expires.
        //
        let expireAt = new Date()
        expireAt.setSeconds(expireAt.getSeconds() + env.ORDER_EXPIRE_AT)

        for (const oi of orderItems) {
          const orderItem = await OrderItem.findById(oi._id.toString())
          orderItem!.expireAt = expireAt
          await orderItem!.save()
        }

        _order.sessionId = body.sessionId
        _order.status = wexcommerceTypes.OrderStatus.Pending
        _order.expireAt = expireAt

        if (!_user.verified) {
          //
          // Non verified and active users created from checkout with Stripe/PayPal are temporary
          // and are automatically deleted if the payment checkout session expires.
          //
          expireAt = new Date()
          expireAt.setSeconds(expireAt.getSeconds() + env.USER_EXPIRE_AT)

          _user.expireAt = expireAt
          await _user.save()
        }
      }
    }

    __order = new Order(_order)
    await __order.save()

    if (paidViaPaymentIntent) {
      // Update product stock quantities
      for (const orderItem of orderItems) {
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

      try {
        await confirm(_user, __order, orderItems, settings, paymentType, deliveryType)
        await notify(env.ADMIN_EMAIL, __order, _user, settings)
      } catch (notifyErr) {
        logger.error(`[order.checkout] Order ${__order._id.toString()} paid, but sending emails or notifications failed`, notifyErr)
      }
    } else if (paymentType !== wexcommerceTypes.PaymentType.CreditCard) {
      // user confirmation email
      await confirm(_user, __order, orderItems, settings, paymentType, deliveryType)

      // notify admin
      await notify(env.ADMIN_EMAIL, __order, _user, settings)
    }

    res.status(200).send({ orderId: __order._id.toString() })
  } catch (err) {
    for (const orderItem of orderItems) {
      await orderItem.deleteOne()
    }
    if (__order?._id.toString()) {
      await deleteNotifications(__order?._id.toString())
      await __order.deleteOne()
    }
    logger.error(`[order.checkout] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Delete notifications related to an order.
 *
 * @async
 * @param {string} orderId 
 * @returns {*} 
 */
export const deleteNotifications = async (orderId: string) => {
  const notifications = await Notification.find({ order: orderId })
  for (const notification of notifications) {
    const nc = await NotificationCounter.findOne({ user: notification.user })
    if (nc?.count) {
      nc.count -= 1
      await nc.save()
    }
    await notification.deleteOne()
  }
}

/**
 * Update order status.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const update = async (req: Request, res: Response) => {
  try {
    const { user: userId, id } = req.params
    const { status }: wexcommerceTypes.UpdateOrderPayload = req.body

    if (!helper.isValidObjectId(userId as string)) {
      throw new Error('User id not valid')
    }

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Order id not valid')
    }

    const admin = await User.findOne({ _id: userId, type: wexcommerceTypes.UserType.Admin })
    if (!admin) {
      throw new Error(`Admin user ${userId} not found.`)
    }

    const order = await Order
      .findById(id)
      .populate<{ user: env.User }>('user')

    if (order) {
      order.status = status
      await order.save()

      // user confirmation email
      const _user = order.user as env.User

      const settings = await Setting.findOne({})
      if (!settings) {
        throw new Error('Settings not found')
      }
      i18n.locale = settings.language

      const message = i18n.t('ORDER_UPDATED_PART_1') + order._id + i18n.t('ORDER_UPDATED_PART_2')

      const mailOptions = {
        from: env.SMTP_FROM,
        to: _user.email,
        subject: i18n.t('ORDER_UPDATED_PART_1') + order._id + i18n.t('ORDER_UPDATED_PART_2'),
        html: `<p>${i18n.t('HELLO')}${_user.fullName},<br><br>${message}<br><br>${i18n.t('ORDER_CONFIRMED_PART_3')}<br><br>${helper.joinURL(env.FRONTEND_HOST, 'orders')
          }?o=${encodeURIComponent(order._id.toString())
          }<br><br>${i18n.t('REGARDS')}<br>`
          + '</p>',
      }
      await mailHelper.sendMail(mailOptions)

      // user notification
      const notification = new Notification({ user: _user._id.toString(), message, order: order._id })

      await notification.save()
      let counter = await NotificationCounter.findOne({ user: _user._id.toString() })
      if (counter) {
        counter.count += 1
        await counter.save()
      } else {
        counter = new NotificationCounter({ user: _user._id.toString(), count: 1 })
        await counter.save()
      }

      res.sendStatus(200)
      return
    }

    res.sendStatus(204)
  } catch (err) {
    logger.error(`[ordert.update] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Delete order.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const deleteOrder = async (req: Request, res: Response) => {
  try {
    const { user: userId, id } = req.params

    if (!helper.isValidObjectId(userId as string)) {
      throw new Error('User id not valid')
    }

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('User id not valid')
    }

    const admin = await User.findOne({ _id: userId, type: wexcommerceTypes.UserType.Admin })
    if (!admin) {
      throw new Error(`admin user ${userId} not found`)
    }

    const order = await Order.findByIdAndDelete(id)
    if (order) {
      await OrderItem.deleteMany({ _id: { $in: order.orderItems as mongoose.Types.ObjectId[] } })
      res.sendStatus(200)
      return
    }
    res.sendStatus(204)
  } catch (err) {
    logger.error(`[order.delete] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Delete temporary Order created from checkout session.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const deleteTempOrder = async (req: Request, res: Response) => {
  const { orderId, sessionId } = req.params

  try {
    if (!helper.isValidObjectId(orderId as string)) {
      throw new Error('Order id not valid')
    }

    const order = await Order.findOne({ _id: orderId, sessionId, status: wexcommerceTypes.OrderStatus.Pending, expireAt: { $ne: null } })
    if (order) {
      const user = await User.findOne({ _id: order.user, verified: false, expireAt: { $ne: null } })
      await user?.deleteOne()
      await OrderItem.deleteMany({ _id: { $in: order.orderItems as mongoose.Types.ObjectId[] } })
      await order.deleteOne()
    }

    res.sendStatus(200)
  } catch (err) {
    logger.error(`[order.deleteTempOrder] ${i18n.t('DB_ERROR')} ${JSON.stringify({ orderId, sessionId })}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Get orders.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const getOrder = async (req: Request, res: Response) => {
  try {
    const { id } = req.params
    const sessionUserId = req.user?._id
    const sessionUser = sessionUserId ? await User.findById(sessionUserId) : null

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Order id not valid')
    }

    const data = await Order.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(id as string) } },
      {
        $lookup: {
          from: 'User',
          let: { userId: '$user' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$userId'] },
              },
            },
          ],
          as: 'user',
        },
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: false } },
      {
        $lookup: {
          from: 'OrderItem',
          let: { orderItems: '$orderItems' },
          pipeline: [
            {
              $match: {
                $expr: { $in: ['$_id', '$$orderItems'] },
              },
            },
            {
              $lookup: {
                from: 'Product',
                let: { productId: '$product' },
                pipeline: [
                  {
                    $match: { $expr: { $eq: ['$_id', '$$productId'] } },
                  },
                ],
                as: 'product',
              },
            },
            { $unwind: { path: '$product', preserveNullAndEmptyArrays: false } },
          ],
          as: 'orderItems',
        },
      },
      {
        $match: { orderItems: { $not: { $size: 0 } } },
      },
      {
        $lookup: {
          from: 'PaymentType',
          let: { paymentTypeId: '$paymentType' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$paymentTypeId'] },
              },
            },
          ],
          as: 'paymentType',
        },
      },
      { $unwind: { path: '$paymentType', preserveNullAndEmptyArrays: false } },
      {
        $lookup: {
          from: 'DeliveryType',
          let: { deliveryTypeId: '$deliveryType' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$deliveryTypeId'] },
              },
            },
          ],
          as: 'deliveryType',
        },
      },
      { $unwind: { path: '$deliveryType', preserveNullAndEmptyArrays: false } },
    ])
    if (data.length > 0) {
      const order = data[0]

      // Role-Based Authorization Check
      const isOwner = !!sessionUserId && order.user._id.toString() === sessionUserId
      const isAdmin = !!sessionUser && sessionUser.type === wexcommerceTypes.UserType.Admin

      if (!isOwner && !isAdmin) {
        logger.error(`[order.getOrder] Forbidden access to order ${id}`)
        res.status(403).send('Forbidden: Access denied')
        return
      }

      const { _id, fullName } = order.user
      order.user = { _id, fullName }
      res.json(order)
      return
    }
    res.sendStatus(204)
  } catch (err) {
    logger.error(`[order.getOrder] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Get orders.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const getOrders = async (req: Request, res: Response) => {
  try {
    // const { user: userId } = req.params

    // if (!helper.isValidObjectId(userId as string)) {
    //   throw new Error('User id not valid')
    // }

    // const user = await User.findOne({ _id: userId })

    // if (!user) {
    //   throw new Error(`User ${userId} not found`)
    // }

    // begin of security check
    const sessionUserId = req.user?._id
    const sessionUser = await User.findById(sessionUserId)
    if (!sessionUser) {
      logger.error(`[booking.getBookings] Unauthorized attempt to get bookings by user ${sessionUserId}`)
      res.status(403).send('Forbidden: You cannot get booking information')
      return
    }
    // end of security check

    const page = parseInt(req.params.page as string, 10)
    const size = parseInt(req.params.size as string as string, 10)
    const keyword = escapeStringRegexp(String(req.query.s || ''))
    const options = 'i'

    const { paymentTypes, deliveryTypes, statuses }: wexcommerceTypes.GetOrdersPayload = req.body

    let $match: mongoose.QueryFilter<any> = {}
    if (sessionUser.type === wexcommerceTypes.UserType.User) {
      $match = {
        $and: [
          { 'user._id': { $eq: new mongoose.Types.ObjectId(sessionUserId) } },
          { 'paymentType.name': { $in: paymentTypes } },
          { 'deliveryType.name': { $in: deliveryTypes } },
          { status: { $in: statuses } },
          { expireAt: null },
        ],
      }
    } else if (sessionUser.type === wexcommerceTypes.UserType.Admin) {
      $match = {
        $and: [
          { 'paymentType.name': { $in: paymentTypes } },
          { 'deliveryType.name': { $in: deliveryTypes } },
          { status: { $in: statuses } },
          { expireAt: null },
        ],
      }
    }

    let isObjectId = false
    if (keyword) {
      isObjectId = helper.isValidObjectId(keyword)

      if (isObjectId) {
        $match.$and!.push({ _id: { $eq: new mongoose.Types.ObjectId(keyword) } })
      }
    }

    const { from, to, sortBy }: wexcommerceTypes.GetOrdersPayload = req.body

    if (from) {
      $match.$and!.push({ createdAt: { $gt: new Date(from) } })
    }
    if (to) {
      $match.$and!.push({ createdAt: { $lt: new Date(to) } })
    }

    let $sort: Record<string, 1 | -1 | Expression.Meta> = { createdAt: -1 } // dateDesc default
    if (sortBy) {
      if (sortBy === wexcommerceTypes.SortOrderBy.dateAsc) {
        $sort = { createdAt: 1 }
      }
    }

    // page search (aggregate)
    const data = await Order.aggregate([
      {
        $lookup: {
          from: 'User',
          let: { userId: '$user' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$userId'] },
              },
            },
            {
              $project: {
                password: 0,
                expireAt: 0,
              },
            },
          ],
          as: 'user',
        },
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: false } },
      {
        $lookup: {
          from: 'OrderItem',
          let: { orderItems: '$orderItems' },
          pipeline: [
            {
              $match: {
                $expr: { $in: ['$_id', '$$orderItems'] },
              },
            },
            {
              $lookup: {
                from: 'Product',
                let: { productId: '$product' },
                pipeline: [
                  {
                    $match: { $expr: { $eq: ['$_id', '$$productId'] } },
                  },
                ],
                as: 'product',
              },
            },
            { $unwind: { path: '$product', preserveNullAndEmptyArrays: false } },
          ],
          as: 'orderItems',
        },
      },
      {
        $match:
          isObjectId ? {}
            : {
              $or: [
                { 'orderItems.product.name': { $regex: keyword, $options: options } },
                { 'user.fullName': { $regex: keyword, $options: options } },
              ],
            },
      },
      {
        $match: { orderItems: { $not: { $size: 0 } } },
      },
      {
        $lookup: {
          from: 'PaymentType',
          let: { paymentTypeId: '$paymentType' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$paymentTypeId'] },
              },
            },
          ],
          as: 'paymentType',
        },
      },
      { $unwind: { path: '$paymentType', preserveNullAndEmptyArrays: false } },
      {
        $lookup: {
          from: 'DeliveryType',
          let: { deliveryTypeId: '$deliveryType' },
          pipeline: [
            {
              $match: {
                $expr: { $eq: ['$_id', '$$deliveryTypeId'] },
              },
            },
          ],
          as: 'deliveryType',
        },
      },
      { $unwind: { path: '$deliveryType', preserveNullAndEmptyArrays: false } },
      { $match },
      {
        $facet: {
          resultData: [
            { $sort },
            { $skip: ((page - 1) * size) },
            { $limit: size },
          ],
          pageInfo: [
            {
              $count: 'totalRecords',
            },
          ],
        },
      },
    ], { collation: { locale: env.DEFAULT_LANGUAGE, strength: 2 } })

    if (data.length > 0) {
      const orders = data[0].resultData

      for (const order of orders) {
        const { _id, fullName } = order.user
        order.user = { _id, fullName }
      }
    }

    res.json(data)
  } catch (err) {
    logger.error(`[order.getOrders] ${i18n.t('DB_ERROR')}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}
