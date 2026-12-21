
const assert = require( "assert" )
const events = require( "events" )

const callstore = require( "./store.js" )
const call = require( "./call.js" )


/** @class */
class callmanager {
  /**
  Construct our callmanager object with all defaults.
  @constructor
  @hideconstructor
  @param {object} options
  */
  constructor( options ) {
    this.options = options

    if( undefined === this.options.em  ) {
      this.options.em = new events.EventEmitter()
    }
  }


  /**
    Configure our call manager to listen for invite events from dratchio
    @private
  */
  _use() {
    this.options.srf.use( "invite", this._oninvite.bind( this ) )
  }

  /**
    Parse invite maessages from drachtio.
    @private
  */
  // eslint-disable-next-line complexity
  async _oninvite( req, res, next ) {
    if( "INVITE" !== req.msg.method ) return next()

    let calldesc
    
    try {
      calldesc = {
        "callid": req.getParsedHeader( "call-id" ),
        "tags": {
          "remote": req.getParsedHeader( "from" ).params.tag,
          "local": ""
        }
      }
    } catch( e ) {
      console.error( e )
      return
    }
    

    let c = await callstore.getbycallid( calldesc )
    if( c ) {
      /* a later INVITE on an unanswered call's Call-ID and From tag: answer
         it if checking it throws (the registrar, say), rather than leave the
         rejection to srf and the INVITE to its transaction's timeout */
      try {
        await c._onauth( req, res )
      } catch( e ) {
        console.trace( e )
        if( !res.finalResponseSent ) res.send( 500 )
      }
      return
    }

    try {
      c = await call.frominvite( req, res )
    } catch( e ) {
      console.error( e )
      return
    }

    if( this.onnewcall ) {
      try {
        await this.onnewcall( c )
      } catch( e ) {
        try{
          /* auth failed or timed out excluded as this is noral(ish) */
          if( "object" === typeof e ) {
            if( 403 === e.code ) return
            if( 408 === e.code ) return
            if( true === e.normalandsilent ) return
          }

          console.trace( e )

          if( c.destroyedcancelledorhungup ) return
        
          c.hangup( this.hangupcodes.SERVER_ERROR )
        } catch( e ) {
          console.error( e )
        }
      }
    }
  }

  /**
    Callback registered to process a new call.
    @callback oncallCallback
    @param {call} call a new call object.
  */

  /**
    Register callback to handle newcall events.
    @param {string} event - the event type - only "call.in" supported
    @param {oncallCallback} cb
  */
  on( event, cb ) {
    if( "call" === event || "call.in" === event /* prefered - more descriptive */ ) {
      this.onnewcall = cb
      return
    }
    this.options.em.on( event, cb )
  }

  once( event, cb ) {
    this.options.em.once( event, cb )
  }

  off( event, cb ) {
    this.options.em.off( event, cb )
  }

  /**
    Return dict of hangup-codes
  */
  get hangupcodes() {
    return call.hangupcodes
  }
}

/** @module callmanager */
/**
@function callmanager
@summary create and return the instance of the callmanager (only one can be created).
Is configured to use drachtio and registers emitter for presence.
@return {callmanager}
*/
let cm
module.exports.callmanager = ( options ) => {
  if( cm ) return cm

  assert( undefined !== options.srf )
  cm = new callmanager( options )
  call.setcallmanager( cm )
  // @ts-ignore
  cm._use()
  return cm
}

module.exports.call = call
module.exports.hangupcodes = call.hangupcodes

/* Only used for testing - not expected to be used in production */
module.exports._clear = () => {
  cm = false
  callstore.clear()
}
