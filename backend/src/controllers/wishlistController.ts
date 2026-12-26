import mongoose from 'mongoose'
import { Request, Response } from 'express'
import * as wexcommerceTypes from ':wexcommerce-types'
import * as logger from '../utils/logger'
import i18n from '../lang/i18n'
import * as helper from '../utils/helper'
import * as env from '../config/env.config'
import Wishlist from '../models/Wishlist'
import User from '../models/User'
import Cart from '../models/Cart'

/**
 * Helper to validate and authorize access to user wishlist resources.
 * Ensures the caller is authenticated and is either an admin or the target owner.
 *
 * @param {Request} req
 * @param {Response} res
 * @param {string} targetUserId
 * @returns {mongoose.Types.ObjectId | null}
 */
const getAuthorizedWishlistUserId = (
  req: Request,
  res: Response,
  targetUserId: string,
): mongoose.Types.ObjectId | null => {
  const sessionUser = req.user
  if (!sessionUser || !helper.isValidObjectId(sessionUser._id)) {
    res.status(401).send({ message: 'Unauthorized!' })
    return null
  }

  if (!helper.isValidObjectId(targetUserId)) {
    res.status(400).send(i18n.t('ERROR') + ' Invalid user ID')
    return null
  }

  // Non-admin callers can only access their own wishlist resources
  if (sessionUser.type !== wexcommerceTypes.UserType.Admin) {
    if (sessionUser._id !== targetUserId) {
      res.status(403).send('Forbidden: Access denied')
      return null
    }
    return new mongoose.Types.ObjectId(sessionUser._id)
  }

  return new mongoose.Types.ObjectId(targetUserId)
}

/**
 * Add item to wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const addItem = async (req: Request, res: Response) => {
  try {
    const { body }: { body: wexcommerceTypes.AddWishlistItemPayload } = req
    const { userId, productId } = body

    const targetUserId = getAuthorizedWishlistUserId(req, res, userId)
    if (!targetUserId) {
      return
    }

    if (!helper.isValidObjectId(productId)) {
      throw new Error('Product Id not valid')
    }

    const user = await User.findById(targetUserId)
    if (!user) {
      throw new Error(`User ${userId} not found`)
    }

    let wishlist = await Wishlist.findOne({ user: targetUserId })
    if (!wishlist) {
      wishlist = new Wishlist({ user: targetUserId, products: [] })
    }
    wishlist.products.push(new mongoose.Types.ObjectId(productId))
    await wishlist.save()

    res.status(200).json(wishlist._id)
  } catch (err) {
    logger.error(`[wishlist.addItem] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Delete wishlist item.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const deleteItem = async (req: Request, res: Response) => {
  try {
    const { wishlist: wishlistId, product: productId } = req.params

    if (!helper.isValidObjectId(wishlistId as string)) {
      throw new Error('Wishlist Id not valid')
    }

    if (!helper.isValidObjectId(productId as string)) {
      throw new Error('Product Id not valid')
    }

    const wishlist = await Wishlist.findById(wishlistId)

    if (wishlist) {
      if (!getAuthorizedWishlistUserId(req, res, wishlist.user.toString())) {
        return
      }

      await wishlist.updateOne({ $pull: { products: new mongoose.Types.ObjectId(productId as string) } })
      res.sendStatus(200)
      return
    }
    res.sendStatus(204)
  } catch (err) {
    logger.error(`[wishlist.deleteItem] ${i18n.t('DB_ERROR')} ${req.body}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Get wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const getWishlist = async (req: Request, res: Response) => {
  try {
    const { id } = req.params
    const { cartId } = req.query

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Wishlist Id not valid')
    }

    const wishlist = await Wishlist
      .findById(id)
      .populate<{ products: wexcommerceTypes.Product[] }>('products')
      .lean()

    if (wishlist) {
      if (!getAuthorizedWishlistUserId(req, res, wishlist.user.toString())) {
        return
      }

      let cartProducts: string[] = []
      if (cartId) {
        if (!helper.isValidObjectId(cartId as string)) {
          throw new Error('Cart Id not valid')
        }

        const cart = await Cart
          .findById(cartId)
          .populate<{ cartItems: env.CartItem[] }>('cartItems')
          .lean()

        if (cart) {
          if (cart.user && !getAuthorizedWishlistUserId(req, res, cart.user.toString())) {
            return
          }
          cartProducts = cart.cartItems.map((cartItem) => cartItem.product.toString())
        }
      }

      for (const product of wishlist.products) {
        product.inWishlist = true

        if (cartProducts.includes(product._id.toString())) {
          product.inCart = true
        }
      }

      res.json(wishlist)
      return
    }
    res.sendStatus(204)
  } catch (err) {
    logger.error(`[wishlist.getWishlist] ${i18n.t('DB_ERROR')} ${req.params.id}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Get number of wishlist items in a wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const getWishlistCount = async (req: Request, res: Response) => {
  try {
    const { id } = req.params

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Wishlist Id not valid')
    }

    const wishlist = await Wishlist.findById(id)

    if (wishlist) {
      if (!getAuthorizedWishlistUserId(req, res, wishlist.user.toString())) {
        return
      }

      res.json(wishlist.products.length)
      return
    }

    res.json(0)
  } catch (err) {
    logger.error(`[wishlist.getWishlistCount] ${i18n.t('DB_ERROR')} ${req.params.id}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Get user's wishlist ID.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const getWishlistId = async (req: Request, res: Response) => {
  try {
    const { user } = req.params

    const targetUserId = getAuthorizedWishlistUserId(req, res, user as string)
    if (!targetUserId) {
      return
    }

    const wishlist = await Wishlist.findOne({ user: targetUserId })

    if (wishlist) {
      res.json(wishlist._id.toString())
      return
    }

    res.json(null)
  } catch (err) {
    logger.error(`[wishlist.getWishlistId] ${i18n.t('DB_ERROR')}`, err)
    res.status(400).json(null)
  }
}

/**
 * Clear wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const clearWishlist = async (req: Request, res: Response) => {
  try {
    const { id } = req.params

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Wishlist Id not valid')
    }

    const wishlist = await Wishlist.findById(id)

    if (wishlist) {
      if (!getAuthorizedWishlistUserId(req, res, wishlist.user.toString())) {
        return
      }

      wishlist.products = []
      await wishlist.save()
      res.sendStatus(200)
      return
    }

    res.sendStatus(204)
  } catch (err) {
    logger.error(`[wishlist.clearWishlist] ${i18n.t('DB_ERROR')}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Update wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const update = async (req: Request, res: Response) => {
  try {
    const { id, user } = req.params

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Wishlist Id not valid')
    }

    const targetUserId = getAuthorizedWishlistUserId(req, res, user as string)
    if (!targetUserId) {
      return
    }

    const wishlist = await Wishlist.findById(id)

    if (wishlist) {
      if (!getAuthorizedWishlistUserId(req, res, wishlist.user.toString())) {
        return
      }

      wishlist.user = targetUserId
      await wishlist.save()

      res.sendStatus(200)
      return
    }
    res.sendStatus(204)
  } catch (err) {
    logger.error(`[wishlist.update] ${i18n.t('DB_ERROR')}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}

/**
 * Check wishlist.
 *
 * @async
 * @param {Request} req
 * @param {Response} res
 * @returns {unknown}
 */
export const check = async (req: Request, res: Response) => {
  try {
    const { id, user } = req.params

    if (!helper.isValidObjectId(id as string)) {
      throw new Error('Wishlist Id not valid')
    }

    const targetUserId = getAuthorizedWishlistUserId(req, res, user as string)
    if (!targetUserId) {
      return
    }

    const wishlist = await Wishlist.findOne({ user: targetUserId, _id: id })

    if (wishlist) {
      res.sendStatus(200)
      return
    }

    res.sendStatus(204)
  } catch (err) {
    logger.error(`[wishlist.check] ${i18n.t('DB_ERROR')}`, err)
    res.status(400).send(i18n.t('DB_ERROR') + err)
  }
}
