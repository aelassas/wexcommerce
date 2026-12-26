import 'dotenv/config'
import request from 'supertest'
import mongoose from 'mongoose'
import * as wexcommerceTypes from ':wexcommerce-types'
import * as databaseHelper from '../src/utils/databaseHelper'
import * as testHelper from './testHelper'
import app from '../src/app'
import * as env from '../src/config/env.config'
import Product from '../src/models/Product'
import Wishlist from '../src/models/Wishlist'
import User from '../src/models/User'
import Cart from '../src/models/Cart'

let PRODUCT1_ID: string
let PRODUCT2_ID: string
let USER_ID: string
let WISHLIST_ID: string

//
// Connecting and initializing the database before running the test suite
//
beforeAll(async () => {
  testHelper.initializeLogger()

  await databaseHelper.connect(env.DB_URI, false, false)

  await testHelper.initialize()

  const product1 = new Product({
    name: 'Product 1',
    description: 'Description',
    categories: [testHelper.GetRandromObjectIdAsString()],
    price: 10,
    quantity: 2,
  })
  await product1.save()

  const product2 = new Product({
    name: 'Product 2',
    description: 'Description',
    categories: [testHelper.GetRandromObjectIdAsString()],
    price: 10,
    quantity: 2,
  })
  await product2.save()

  PRODUCT1_ID = product1._id.toString()
  PRODUCT2_ID = product2._id.toString()
  USER_ID = testHelper.getUserId()
})

//
// Closing and cleaning the database connection after running the test suite
//
afterAll(async () => {
  if (mongoose.connection.readyState) {
    await Product.deleteMany({ _id: { $in: [PRODUCT1_ID, PRODUCT2_ID] } })
    await Wishlist.deleteOne({ _id: WISHLIST_ID })
    await testHelper.close()
    await databaseHelper.close()
  }
})

//
// Unit tests
//

describe('POST /api/add-wishlist-item', () => {
  it('should add a wishlist item', async () => {
    const token = await testHelper.signinAsAdmin()

    // init
    const wishlist = new Wishlist({ user: USER_ID, products: [PRODUCT1_ID] })
    await wishlist.save()

    // test success (wishlist exists)
    const payload: wexcommerceTypes.AddWishlistItemPayload = { userId: USER_ID, productId: PRODUCT2_ID }
    let res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeTruthy()

    // test success (no wishlist)
    await wishlist.deleteOne()
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeTruthy()
    WISHLIST_ID = res.body

    // test add product1 to wishlist
    payload.productId = PRODUCT1_ID
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeTruthy()
    expect((await Wishlist.findOne({ _id: WISHLIST_ID }))?.products.length).toBe(2)

    // test failure (user id not valid)
    payload.userId = '0'
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(400)

    // test failure (product id not valid)
    payload.userId = USER_ID
    payload.productId = '0'
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(400)

    // test failure (user not found)
    payload.userId = testHelper.GetRandromObjectIdAsString()
    payload.productId = PRODUCT2_ID
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, token)
      .send(payload)
    expect(res.statusCode).toBe(400)
  })
})

describe('DELETE /api/delete-wishlist-item/:wishlist/:product', () => {
  it('should delete a wishlist item', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    expect(await Wishlist.findOne({ _id: WISHLIST_ID, products: PRODUCT2_ID })).toBeTruthy()
    let res = await request(app)
      .delete(`/api/delete-wishlist-item/${WISHLIST_ID}/${PRODUCT2_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(await Wishlist.findOne({ _id: WISHLIST_ID, products: PRODUCT2_ID })).toBeFalsy()
    expect((await Wishlist.findOne({ _id: WISHLIST_ID }))?.products.length).toBe(1)

    // test wishlist not found
    res = await request(app)
      .delete(`/api/delete-wishlist-item/${testHelper.GetRandromObjectIdAsString()}/${PRODUCT2_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(204)

    // test failure (wishlist id not valid)
    res = await request(app)
      .delete(`/api/delete-wishlist-item/0/${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)

    // test failure (product id not valid)
    res = await request(app)
      .delete(`/api/delete-wishlist-item/${testHelper.GetRandromObjectIdAsString()}/0`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /api/wishlist/:id', () => {
  it('should get a wishlist', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    let res = await request(app)
      .get(`/api/wishlist/${WISHLIST_ID}?cartId=${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeTruthy()

    // test wishlist not found
    res = await request(app)
      .get(`/api/wishlist/${testHelper.GetRandromObjectIdAsString()}?cartId=${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(204)

    // test failure (id not valid)
    res = await request(app)
      .get('/api/wishlist/0?cartId=0')
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /api/wishlist-count/:id', () => {
  it('should get a wishlist count', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    let res = await request(app)
      .get(`/api/wishlist-count/${WISHLIST_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(1)

    // test wishlist not found
    res = await request(app)
      .get(`/api/wishlist-count/${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(0)

    // test failure (id not valid)
    res = await request(app)
      .get('/api/wishlist-count/0')
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /api/wishlist-id/:user', () => {
  it('should get wishlist id', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    let res = await request(app)
      .get(`/api/wishlist-id/${USER_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(WISHLIST_ID)

    // test wishlist not found
    res = await request(app)
      .get(`/api/wishlist-id/${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeNull()

    // test failure (user id not valid)
    res = await request(app)
      .get('/api/wishlist-id/0')
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('DELETE /api/clear-wishlist/:id', () => {
  it('should get wishlist id', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    let wishlist = await Wishlist.findById(WISHLIST_ID)
    expect(wishlist!.products.length).toBe(1)
    let res = await request(app)
      .delete(`/api/clear-wishlist/${WISHLIST_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    wishlist = await Wishlist.findById(WISHLIST_ID)
    expect(wishlist!.products.length).toBe(0)

    // test wishlist not found
    res = await request(app)
      .delete(`/api/clear-wishlist/${testHelper.GetRandromObjectIdAsString()}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(204)

    // test failure (wishlist id not valid)
    res = await request(app)
      .delete('/api/clear-wishlist/0')
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('PUT /api/update-wishlist/:id/:user', () => {
  it("should update wishlist's user", async () => {
    const token = await testHelper.signinAsAdmin()

    // init
    const randomUserId = testHelper.GetRandromObjectIdAsString()

    // test success (random user id)
    let res = await request(app)
      .put(`/api/update-wishlist/${WISHLIST_ID}/${randomUserId}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    let wishlist = await Wishlist.findById(WISHLIST_ID)
    expect(wishlist!.user.toString()).toBe(randomUserId)

    // test success (user id)
    res = await request(app)
      .put(`/api/update-wishlist/${WISHLIST_ID}/${USER_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)
    wishlist = await Wishlist.findById(WISHLIST_ID)
    expect(wishlist!.user.toString()).toBe(USER_ID)

    // test wishlist not found
    res = await request(app)
      .put(`/api/update-wishlist/${testHelper.GetRandromObjectIdAsString()}/${randomUserId}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(204)

    // test failure (wishlist id not valid)
    res = await request(app)
      .put(`/api/update-wishlist/0/${randomUserId}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)

    // test failure (user id not valid)
    res = await request(app)
      .put(`/api/update-wishlist/${WISHLIST_ID}/0`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /api/check-wishlist/:id/:user', () => {
  it('should check wishlist if wishlist exists', async () => {
    const token = await testHelper.signinAsAdmin()

    // test success
    let res = await request(app)
      .get(`/api/check-wishlist/${WISHLIST_ID}/${USER_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(200)

    // test wishlist not found
    res = await request(app)
      .get(`/api/check-wishlist/${testHelper.GetRandromObjectIdAsString()}/${USER_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(204)

    // test failure (wishlist id not valid)
    res = await request(app)
      .get(`/api/check-wishlist/0/${USER_ID}`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)

    // test failure (user id not valid)
    res = await request(app)
      .get(`/api/check-wishlist/${WISHLIST_ID}/0`)
      .set(env.X_ACCESS_TOKEN, token)
    expect(res.statusCode).toBe(400)
  })
})

describe('Wishlist authorization security', () => {
  let victimUserId: string
  let otherUserId: string
  let otherUserToken: string
  let ownerToken: string
  let victimWishlistId: string
  let otherCartId: string

  beforeAll(async () => {
    const victimUser = new User({
      fullName: 'Victim User',
      email: testHelper.GetRandomEmail(),
      language: testHelper.LANGUAGE,
      type: wexcommerceTypes.UserType.User,
    })
    await victimUser.save()
    victimUserId = victimUser._id.toString()

    const otherUser = new User({
      fullName: 'Other User',
      email: testHelper.GetRandomEmail(),
      language: testHelper.LANGUAGE,
      type: wexcommerceTypes.UserType.User,
    })
    await otherUser.save()
    otherUserId = otherUser._id.toString()

    otherUserToken = await testHelper.generateToken(otherUserId)
    ownerToken = await testHelper.generateToken(victimUserId)

    const victimWishlist = new Wishlist({ user: victimUserId, products: [PRODUCT1_ID] })
    await victimWishlist.save()
    victimWishlistId = victimWishlist._id.toString()

    const otherCart = new Cart({ user: otherUserId, cartItems: [] })
    await otherCart.save()
    otherCartId = otherCart._id.toString()
  })

  afterAll(async () => {
    await Wishlist.deleteOne({ _id: victimWishlistId })
    await Cart.deleteOne({ _id: otherCartId })
    await User.deleteMany({ _id: { $in: [victimUserId, otherUserId] } })
  })

  it('forbids another regular user from accessing or modifying the victim wishlist', async () => {
    // addItem
    let res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, otherUserToken)
      .send({ userId: victimUserId, productId: PRODUCT2_ID })
    expect(res.statusCode).toBe(403)

    // deleteItem
    res = await request(app)
      .delete(`/api/delete-wishlist-item/${victimWishlistId}/${PRODUCT1_ID}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // getWishlist
    res = await request(app)
      .get(`/api/wishlist/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // getWishlistCount
    res = await request(app)
      .get(`/api/wishlist-count/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // getWishlistId
    res = await request(app)
      .get(`/api/wishlist-id/${victimUserId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // clearWishlist
    res = await request(app)
      .delete(`/api/clear-wishlist/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // update (transfer victim wishlist to attacker)
    res = await request(app)
      .put(`/api/update-wishlist/${victimWishlistId}/${otherUserId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // update (transfer victim wishlist to victim while authenticated as attacker)
    res = await request(app)
      .put(`/api/update-wishlist/${victimWishlistId}/${victimUserId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // check
    res = await request(app)
      .get(`/api/check-wishlist/${victimWishlistId}/${victimUserId}`)
      .set(env.X_ACCESS_TOKEN, otherUserToken)
    expect(res.statusCode).toBe(403)

    // Verify victim wishlist remains intact
    const victimWishlist = await Wishlist.findById(victimWishlistId)
    expect(victimWishlist).not.toBeNull()
    expect(victimWishlist!.user.toString()).toBe(victimUserId)
    expect(victimWishlist!.products.map((p) => p.toString())).toStrictEqual([PRODUCT1_ID])
  })

  it('forbids reading another user cartId via getWishlist', async () => {
    const res = await request(app)
      .get(`/api/wishlist/${victimWishlistId}?cartId=${otherCartId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(403)
  })

  it('allows the owner to access and modify their own wishlist', async () => {
    // getWishlistId
    let res = await request(app)
      .get(`/api/wishlist-id/${victimUserId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(victimWishlistId)

    // getWishlist
    res = await request(app)
      .get(`/api/wishlist/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)

    // getWishlistCount
    res = await request(app)
      .get(`/api/wishlist-count/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe(1)

    // check
    res = await request(app)
      .get(`/api/check-wishlist/${victimWishlistId}/${victimUserId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)

    // addItem
    res = await request(app)
      .post('/api/add-wishlist-item')
      .set(env.X_ACCESS_TOKEN, ownerToken)
      .send({ userId: victimUserId, productId: PRODUCT2_ID })
    expect(res.statusCode).toBe(200)

    // deleteItem
    res = await request(app)
      .delete(`/api/delete-wishlist-item/${victimWishlistId}/${PRODUCT2_ID}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)

    // clearWishlist
    res = await request(app)
      .delete(`/api/clear-wishlist/${victimWishlistId}`)
      .set(env.X_ACCESS_TOKEN, ownerToken)
    expect(res.statusCode).toBe(200)
  })

  it('rejects unauthenticated requests to wishlist endpoints', async () => {
    const res = await request(app)
      .get(`/api/wishlist/${victimWishlistId}`)
    expect(res.statusCode).toBe(403)
  })
})
