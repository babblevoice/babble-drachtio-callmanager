const expect = require( "chai" ).expect
const callstore = require( "../../lib/store.js" )

describe( "callmanager - store", function() {

  beforeEach( function() {
    callstore.clear()
  } )

  this.afterEach( function() {
    callstore.clear()
  } )

  it( `simple store`, async function() {
    let dummycall = {
      "uuid": "1",
      "_entity": {
        "uri": "1234@domain"
      },
      "sip": {
        "callid": "1234",
        "tags": {
          "local": "",
          "remote": "1111"
        }
      }
    }
    await callstore.set( dummycall )
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 1,
      "storebyrealm": 1
    } )
  } )

  it( `simple store with update of local tag`, async function() {
    let dummycall = {
      "uuid": "1",
      "_entity": {
        "uri": "1234@domain"
      },
      "sip": {
        "callid": "1234",
        "tags": {
          "local": "",
          "remote": "1111"
        }
      }
    }
    await callstore.set( dummycall )
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 1,
      "storebyrealm": 1
    } )

    dummycall.sip.tags.local = "4444"

    await callstore.set( dummycall )
    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 1,
      "storebyuuid": 1,
      "storebyentity": 1,
      "storebyrealm": 1
    } )

    let searchfor = {
      "callid": "1234",
      "tags": {
        "local": dummycall.sip.tags.local,
        "remote": dummycall.sip.tags.remote
      }
    }
    let call = await callstore.getbycallid( searchfor )
    expect( call._entity.uri ).to.be.equal( "1234@domain" )
  } )

  it( `call set three calls add entity`, async function() {

    let dummycall1 = {
      "uuid": "1",
      "sip": {
        "callid": "1234",
        "tags": {
          "local": "",
          "remote": "1111"
        }
      }
    }

    let dummycall2 = {
      "uuid": "2",
      "sip": {
        "callid": "224435",
        "tags": {
          "local": "",
          "remote": "1234"
        }
      }
    }

    let dummycall3 = {
      "uuid": "3",
      "sip": {
        "callid": "555666",
        "tags": {
          "local": "",
          "remote": "4321"
        }
      }
    }

    await callstore.set( dummycall1 )
    await callstore.set( dummycall2 )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 0,
      "storebyrealm": 0
    } )

    dummycall1._entity = {
      "uri": "1000@testdomain"
    }

    await callstore.set( dummycall1 )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 2,
      "storebyuuid": 2,
      "storebyentity": 1,
      "storebyrealm": 1
    } )

    await callstore.set( dummycall3 )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 3,
      "storebyuuid": 3,
      "storebyentity": 1,
      "storebyrealm": 1
    } )

    let c = await callstore.getbycallid( dummycall1.sip )
    expect( c.uuid ).to.equal( "1" )

    let ce = await callstore.getbyentity( dummycall1._entity.uri ) // Map
    expect( ce.get( dummycall1.uuid ).uuid ).to.equal( "1" )

    callstore.delete( dummycall1 )
    callstore.delete( dummycall2 )
    callstore.delete( dummycall3 )

    expect( await callstore.stats() ).to.deep.include( {
      "storebycallid": 0,
      "storebyuuid": 0,
      "storebyentity": 0,
      "storebyrealm": 0
    } )
  } )

  /*
  SIP-344. set() adds a call under its entity and realm as they are, and
  delete() removed it only from the ones it has then. A call whose entity or
  realm changed between them stayed under the old ones for good: an outbound
  leg stored under its contact's host, then authed by a REFER, say.
  */
  describe( "a call whose entity or realm changes", function() {

    const empty = { "storebycallid": 0, "storebyuuid": 0, "storebyentity": 0, "storebyrealm": 0 }

    it( "a call stored under its destination's host, then given an entity, is under the entity's realm alone, and delete leaves nothing", async function() {
      const c = { "uuid": "1", "sip": { "callid": "cid1", "tags": { "local": "", "remote": "" } }, "destination": { "host": "203.0.113.5" } }
      await callstore.set( c )
      expect( ( await callstore.getbyrealm( "203.0.113.5" ) ).size ).to.equal( 1 )

      c._entity = { "username": "bob", "realm": "biloxi.com", "uri": "bob@biloxi.com" }
      await callstore.set( c )

      expect( await callstore.getbyrealm( "203.0.113.5" ) ).to.be.false
      expect( ( await callstore.getbyrealm( "biloxi.com" ) ).size ).to.equal( 1 )
      expect( ( await callstore.getbyentity( "bob@biloxi.com" ) ).size ).to.equal( 1 )

      await callstore.delete( c )
      expect( await callstore.stats() ).to.deep.include( empty )
    } )

    it( "a call whose entity changes is under the new entity and realm alone, and delete leaves nothing", async function() {
      const c = { "uuid": "1", "sip": { "callid": "cid1", "tags": { "local": "", "remote": "" } }, "_entity": { "uri": "alice@atlanta.com" } }
      await callstore.set( c )

      c._entity = { "uri": "bob@biloxi.com" }
      await callstore.set( c )

      expect( await callstore.getbyentity( "alice@atlanta.com" ) ).to.be.false
      expect( await callstore.getbyrealm( "atlanta.com" ) ).to.be.false
      expect( ( await callstore.getbyentity( "bob@biloxi.com" ) ).size ).to.equal( 1 )
      expect( ( await callstore.getbyrealm( "biloxi.com" ) ).size ).to.equal( 1 )

      await callstore.delete( c )
      expect( await callstore.stats() ).to.deep.include( empty )
    } )

    it( "a call whose entity changes after it was last stored is still deleted from the entity and realm it was stored under", async function() {
      const c = { "uuid": "1", "sip": { "callid": "cid1", "tags": { "local": "", "remote": "" } }, "_entity": { "uri": "alice@atlanta.com" } }
      await callstore.set( c )

      c._entity = { "uri": "bob@biloxi.com" }
      await callstore.delete( c )

      expect( await callstore.stats() ).to.deep.include( empty )
    } )

    it( "a call stored under its destination's host alone is deleted from it", async function() {
      const c = { "uuid": "1", "sip": { "callid": "cid1", "tags": { "local": "", "remote": "" } }, "destination": { "host": "203.0.113.5" } }
      await callstore.set( c )
      await callstore.delete( c )

      expect( await callstore.stats() ).to.deep.include( empty )
    } )

    it( "calls that share an entity keep it when one of them changes", async function() {
      const a = { "uuid": "1", "sip": { "callid": "cid1", "tags": { "local": "", "remote": "" } }, "_entity": { "uri": "alice@atlanta.com" } }
      const b = { "uuid": "2", "sip": { "callid": "cid2", "tags": { "local": "", "remote": "" } }, "_entity": { "uri": "alice@atlanta.com" } }
      await callstore.set( a )
      await callstore.set( b )

      b._entity = { "uri": "bob@atlanta.com" }
      await callstore.set( b )

      expect( [ ...( await callstore.getbyentity( "alice@atlanta.com" ) ).keys() ] ).to.deep.equal( [ "1" ] )
      expect( ( await callstore.getbyrealm( "atlanta.com" ) ).size ).to.equal( 2 )

      await callstore.delete( a )
      await callstore.delete( b )
      expect( await callstore.stats() ).to.deep.include( empty )
    } )
  } )
} )
