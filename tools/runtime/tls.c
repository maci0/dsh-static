/* OpenSSL memory BIO ownership; Node certificate/error names follow vendor/node/LICENSE. */
#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <openssl/ssl.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/x509v3.h>
#include "quickjs.h"
extern const char dsh_tls_transport_script[],dsh_tls_transport_script_end[];
static _Thread_local JSClassID context_class,engine_class;
typedef struct {SSL_CTX *ctx;} TLSContext;
typedef struct {unsigned char *data;size_t length;} TLSALPN;
typedef struct {SSL *ssl;TLSALPN alpn;} TLSEngine;
static const char *roots[]={
#define NODE_WANT_INTERNALS 1
#include "vendor/node/node_root_certs.h"
#undef NODE_WANT_INTERNALS
};
static _Thread_local X509_STORE *root_store;
static JSValue error_value(JSContext *ctx,const char *code,const char *message){
  JSValue error=JS_NewError(ctx);if(JS_IsException(error))return error;
  JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,code));JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,message));return error;
}
static const char *verify_code(long error){
#define CASE(name) case X509_V_ERR_##name:return #name;
  switch(error){
    CASE(UNABLE_TO_GET_ISSUER_CERT) CASE(UNABLE_TO_GET_CRL) CASE(UNABLE_TO_DECRYPT_CERT_SIGNATURE)
    CASE(UNABLE_TO_DECRYPT_CRL_SIGNATURE) CASE(UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY) CASE(CERT_SIGNATURE_FAILURE)
    CASE(CRL_SIGNATURE_FAILURE) CASE(CERT_NOT_YET_VALID) CASE(CERT_HAS_EXPIRED) CASE(CRL_NOT_YET_VALID)
    CASE(CRL_HAS_EXPIRED) CASE(ERROR_IN_CERT_NOT_BEFORE_FIELD) CASE(ERROR_IN_CERT_NOT_AFTER_FIELD)
    CASE(ERROR_IN_CRL_LAST_UPDATE_FIELD) CASE(ERROR_IN_CRL_NEXT_UPDATE_FIELD) CASE(OUT_OF_MEM)
    CASE(DEPTH_ZERO_SELF_SIGNED_CERT) CASE(SELF_SIGNED_CERT_IN_CHAIN) CASE(UNABLE_TO_GET_ISSUER_CERT_LOCALLY)
    CASE(UNABLE_TO_VERIFY_LEAF_SIGNATURE) CASE(CERT_CHAIN_TOO_LONG) CASE(CERT_REVOKED) CASE(INVALID_CA)
    CASE(PATH_LENGTH_EXCEEDED) CASE(INVALID_PURPOSE) CASE(CERT_UNTRUSTED) CASE(CERT_REJECTED) CASE(HOSTNAME_MISMATCH)
  }
#undef CASE
  return "UNSPECIFIED";
}
static JSValue openssl_error(JSContext *ctx,SSL *ssl){
  long verification=ssl?SSL_get_verify_result(ssl):X509_V_OK;
  if(verification!=X509_V_OK)return error_value(ctx,verify_code(verification),X509_verify_cert_error_string(verification));
  unsigned long value=ERR_peek_last_error();const char *reason=ERR_reason_error_string(value),*library="OPENSSL";
  switch(ERR_GET_LIB(value)){case ERR_LIB_SSL:library="SSL";break;case ERR_LIB_PEM:library="OSSL_PEM";break;case ERR_LIB_X509:library="OSSL_X509";break;case ERR_LIB_EVP:library="OSSL_EVP";break;case ERR_LIB_PROV:library="OSSL_PROV";break;}
  char code[256],message[512];snprintf(code,sizeof code,"ERR_%s_",library);size_t at=strlen(code);
  for(const char *p=reason?reason:"TLS_FAILURE";*p&&at+1<sizeof code;p++){char c=*p;code[at++]=c>='a'&&c<='z'?c-32:c>='A'&&c<='Z'?c:c>='0'&&c<='9'?c:'_';}code[at]=0;
  ERR_error_string_n(value,message,sizeof message);JSValue error=error_value(ctx,code,message);
  JS_SetPropertyStr(ctx,error,"reason",JS_NewString(ctx,reason?reason:"TLS failure"));ERR_clear_error();return error;
}
static void context_finalizer(JSRuntime *rt,JSValue value){(void)rt;TLSContext *c=JS_GetOpaque(value,context_class);if(c){SSL_CTX_free(c->ctx);free(c);}}
static void engine_finalizer(JSRuntime *rt,JSValue value){(void)rt;TLSEngine *e=JS_GetOpaque(value,engine_class);if(e){SSL_free(e->ssl);free(e->alpn.data);free(e);}}
static TLSContext *get_context(JSContext *ctx,JSValueConst value){return JS_GetOpaque2(ctx,value,context_class);}
static TLSEngine *get_engine(JSContext *ctx,JSValueConst value){TLSEngine *e=JS_GetOpaque2(ctx,value,engine_class);if(e&&!e->ssl){JS_ThrowTypeError(ctx,"TLS engine is closed");return NULL;}return e;}
static BIO *bytes_bio(JSContext *ctx,JSValueConst value){size_t length;uint8_t *data=JS_GetUint8Array(ctx,&length,value);if(!data&&JS_HasException(ctx))return NULL;if(length>INT_MAX){JS_ThrowRangeError(ctx,"TLS input is too large");return NULL;}BIO *bio=BIO_new_mem_buf(data,(int)length);if(!bio)JS_ThrowOutOfMemory(ctx);return bio;}
static int add_ca(JSContext *ctx,X509_STORE *store,JSValueConst bytes,bool crl){
  BIO *bio=bytes_bio(ctx,bytes);if(!bio)return -1;bool added=false;ERR_clear_error();
  if(crl){X509_CRL *item;while((item=PEM_read_bio_X509_CRL(bio,NULL,NULL,NULL))){int ok=X509_STORE_add_crl(store,item);X509_CRL_free(item);if(!ok){BIO_free(bio);return 0;}added=true;}}
  else{X509 *cert;while((cert=PEM_read_bio_X509_AUX(bio,NULL,NULL,NULL))){int ok=X509_STORE_add_cert(store,cert);X509_free(cert);if(!ok){BIO_free(bio);return 0;}added=true;}}
  BIO_free(bio);if(added)ERR_clear_error();return added?1:0;
}
static int load_roots(void){
  if(root_store)return 1;X509_STORE *store=X509_STORE_new();if(!store)return 0;
  for(size_t i=0;i<sizeof roots/sizeof roots[0];i++){
    BIO *bio=BIO_new_mem_buf(roots[i],-1);X509 *cert=bio?PEM_read_bio_X509_AUX(bio,NULL,NULL,NULL):NULL;BIO_free(bio);
    if(!cert||!X509_STORE_add_cert(store,cert)){X509_free(cert);X509_STORE_free(store);return 0;}X509_free(cert);
  }
  root_store=store;return 1;
}
static int array_ca(JSContext *ctx,SSL_CTX *native,JSValueConst options,const char *name,bool crl){
  JSValue list=JS_GetPropertyStr(ctx,options,name);if(JS_IsException(list))return -1;
  if(JS_IsNull(list)||JS_IsUndefined(list)){JS_FreeValue(ctx,list);return 1;}
  JSValue count=JS_GetPropertyStr(ctx,list,"length");uint32_t length;int status=JS_ToUint32(ctx,&length,count);JS_FreeValue(ctx,count);
  for(uint32_t i=0;status>=0&&i<length;i++){JSValue item=JS_GetPropertyUint32(ctx,list,i);int result=JS_IsException(item)?-1:add_ca(ctx,SSL_CTX_get_cert_store(native),item,crl);JS_FreeValue(ctx,item);if(result<=0)status=result<0?-1:-2;}
  if(status>=0&&crl&&length)X509_STORE_set_flags(SSL_CTX_get_cert_store(native),X509_V_FLAG_CRL_CHECK|X509_V_FLAG_CRL_CHECK_ALL);
  JS_FreeValue(ctx,list);return status>=0?1:status==-1?-1:0;
}
static int int_option(JSContext *ctx,JSValueConst options,const char *name,int *out){JSValue value=JS_GetPropertyStr(ctx,options,name);if(JS_IsException(value))return -1;int result=JS_IsUndefined(value)?0:JS_ToInt32(ctx,out,value)<0?-1:1;JS_FreeValue(ctx,value);return result;}
typedef struct{const char *text;size_t size;} Password;
static int password(char *buffer,int size,int writing,void *opaque){(void)writing;Password *secret=opaque;if(!secret||secret->size>(size_t)size)return 0;if(secret->size)memcpy(buffer,secret->text,secret->size);return (int)secret->size;}
static JSValue create_context(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<1||!JS_IsObject(argv[0]))return JS_ThrowTypeError(ctx,"TLS context options required");ERR_clear_error();
  TLSContext *c=calloc(1,sizeof *c);if(!c)return JS_ThrowOutOfMemory(ctx);c->ctx=SSL_CTX_new(TLS_method());if(!c->ctx){free(c);return JS_Throw(ctx,openssl_error(ctx,NULL));}
  SSL_CTX_set_options(c->ctx,SSL_OP_NO_SSLv2|SSL_OP_NO_SSLv3|SSL_OP_NO_COMPRESSION|SSL_OP_NO_RENEGOTIATION);
  SSL_CTX_set_mode(c->ctx,SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER|SSL_MODE_AUTO_RETRY|SSL_MODE_RELEASE_BUFFERS);
  JSValue secure_options=JS_GetPropertyStr(ctx,argv[0],"secureOptions"),honor=JS_GetPropertyStr(ctx,argv[0],"honorCipherOrder");int64_t flags=0;
  if(!JS_IsUndefined(secure_options)&&JS_ToInt64(ctx,&flags,secure_options)<0){JS_FreeValue(ctx,secure_options);JS_FreeValue(ctx,honor);SSL_CTX_free(c->ctx);free(c);return JS_EXCEPTION;}
  if(JS_ToBool(ctx,honor))flags|=SSL_OP_CIPHER_SERVER_PREFERENCE;JS_FreeValue(ctx,secure_options);JS_FreeValue(ctx,honor);SSL_CTX_set_options(c->ctx,(uint64_t)flags);
  int min=TLS1_2_VERSION,max=TLS1_3_VERSION;int result=int_option(ctx,argv[0],"minVersion",&min);if(result>=0)result=int_option(ctx,argv[0],"maxVersion",&max);
  if(result>=0)result=SSL_CTX_set_min_proto_version(c->ctx,min)&&SSL_CTX_set_max_proto_version(c->ctx,max);
  JSValue ca=JS_GetPropertyStr(ctx,argv[0],"ca");bool defaults=JS_IsNull(ca)||JS_IsUndefined(ca);JS_FreeValue(ctx,ca);
  if(result>0&&defaults){result=load_roots();if(result){STACK_OF(X509_OBJECT) *objects=X509_STORE_get0_objects(root_store);for(int i=0;result&&i<sk_X509_OBJECT_num(objects);i++)result=X509_STORE_add_cert(SSL_CTX_get_cert_store(c->ctx),X509_OBJECT_get0_X509(sk_X509_OBJECT_value(objects,i)));}}
  if(result>0)result=array_ca(ctx,c->ctx,argv[0],"ca",false);
  if(result>0)result=array_ca(ctx,c->ctx,argv[0],"crl",true);
  const struct{const char *name;int kind;} strings[]={{"ciphers",0},{"ciphersuites",1},{"sigalgs",2},{"ecdhCurve",3}};
  for(size_t i=0;result>0&&i<sizeof strings/sizeof strings[0];i++){
    JSValue v=JS_GetPropertyStr(ctx,argv[0],strings[i].name);
    if(JS_IsException(v)){result=-1;break;}if(!JS_IsUndefined(v)&&!JS_IsNull(v)){
      const char *text=JS_ToCString(ctx,v);if(!text)result=-1;
      else{result=strings[i].kind==0?SSL_CTX_set_cipher_list(c->ctx,text):strings[i].kind==1?SSL_CTX_set_ciphersuites(c->ctx,text):strings[i].kind==2?SSL_CTX_set1_sigalgs_list(c->ctx,text):SSL_CTX_set1_groups_list(c->ctx,text);if(strings[i].kind==0&&!*text){result=1;ERR_clear_error();}JS_FreeCString(ctx,text);}
    }JS_FreeValue(ctx,v);
  }
  JSValue certs=JS_GetPropertyStr(ctx,argv[0],"cert");
  if(result>0&&!JS_IsUndefined(certs)&&!JS_IsNull(certs)){
    JSValue count=JS_GetPropertyStr(ctx,certs,"length");uint32_t n=0;if(JS_ToUint32(ctx,&n,count)<0)result=-1;JS_FreeValue(ctx,count);bool leaf=false;
    for(uint32_t i=0;result>0&&i<n;i++){
      JSValue value=JS_GetPropertyUint32(ctx,certs,i);BIO *bio=bytes_bio(ctx,value);JS_FreeValue(ctx,value);if(!bio){result=-1;break;}X509 *cert;bool found=false;
      while((cert=PEM_read_bio_X509_AUX(bio,NULL,NULL,NULL))){found=true;if(!leaf){result=SSL_CTX_use_certificate(c->ctx,cert);leaf=true;}else result=SSL_CTX_add1_chain_cert(c->ctx,cert);X509_free(cert);if(!result)break;}
      BIO_free(bio);if(!found)result=0;else if(result>0)ERR_clear_error();
    }
  }JS_FreeValue(ctx,certs);
  JSValue key=JS_GetPropertyStr(ctx,argv[0],"key"),pass=JS_GetPropertyStr(ctx,argv[0],"passphrase");
  if(result>0&&!JS_IsUndefined(key)&&!JS_IsNull(key)){
    Password secret={0};if(!JS_IsUndefined(pass)&&!JS_IsNull(pass))secret.text=JS_ToCStringLen(ctx,&secret.size,pass);BIO *bio=bytes_bio(ctx,key);EVP_PKEY *native=bio?PEM_read_bio_PrivateKey(bio,NULL,password,&secret):NULL;BIO_free(bio);
    if(JS_HasException(ctx))result=-1;else result=native?SSL_CTX_use_PrivateKey(c->ctx,native)&&(!SSL_CTX_get0_certificate(c->ctx)||SSL_CTX_check_private_key(c->ctx)):0;EVP_PKEY_free(native);if(secret.text)JS_FreeCString(ctx,secret.text);
  }JS_FreeValue(ctx,key);JS_FreeValue(ctx,pass);
  if(result<=0||JS_HasException(ctx)){SSL_CTX_free(c->ctx);free(c);return JS_HasException(ctx)?JS_EXCEPTION:JS_Throw(ctx,openssl_error(ctx,NULL));}
  JSValue object=JS_NewObjectClass(ctx,context_class);if(JS_IsException(object)){SSL_CTX_free(c->ctx);free(c);return object;}JS_SetOpaque(object,c);return object;
}
static int allow_verify(int valid,X509_STORE_CTX *store){(void)valid;(void)store;return 1;}
static int select_alpn(SSL *ssl,const unsigned char **out,unsigned char *outlen,const unsigned char *in,unsigned int inlen,void *opaque){
  (void)opaque;TLSALPN *alpn=SSL_get_app_data(ssl);if(!alpn||!alpn->length)return SSL_TLSEXT_ERR_NOACK;
  unsigned char *selected=NULL;int result=SSL_select_next_proto(&selected,outlen,alpn->data,(unsigned int)alpn->length,in,inlen);*out=selected;return result==OPENSSL_NPN_NEGOTIATED?SSL_TLSEXT_ERR_OK:SSL_TLSEXT_ERR_ALERT_FATAL;
}
static JSValue create_engine(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<6)return JS_ThrowTypeError(ctx,"TLS engine options required");TLSContext *c=get_context(ctx,argv[0]);if(!c)return JS_EXCEPTION;
  TLSEngine *e=calloc(1,sizeof *e);if(!e)return JS_ThrowOutOfMemory(ctx);e->ssl=SSL_new(c->ctx);BIO *in=BIO_new(BIO_s_mem()),*out=BIO_new(BIO_s_mem());
  if(!e->ssl||!in||!out){SSL_free(e->ssl);BIO_free(in);BIO_free(out);free(e);return JS_ThrowOutOfMemory(ctx);}
  SSL_set_bio(e->ssl,in,out);SSL_set_app_data(e->ssl,&e->alpn);BIO_set_mem_eof_return(in,-1);
  bool server=JS_ToBool(ctx,argv[1]),request=JS_ToBool(ctx,argv[2]),reject=JS_ToBool(ctx,argv[3]);
  SSL_set_verify(e->ssl,!server||request?SSL_VERIFY_PEER|(server&&reject?SSL_VERIFY_FAIL_IF_NO_PEER_CERT:0):SSL_VERIFY_NONE,allow_verify);
  size_t length;uint8_t *alpn=JS_GetUint8Array(ctx,&length,argv[5]);int success=1;
  if(!alpn&&JS_HasException(ctx))success=0;
  else if(length>UINT_MAX)success=0;
  else if(length){for(size_t offset=0;offset<length;){size_t part=alpn[offset++];if(!part||part>length-offset){success=0;break;}offset+=part;}e->alpn.data=success?malloc(length):NULL;if(!e->alpn.data)success=0;else{memcpy(e->alpn.data,alpn,length);e->alpn.length=length;if(!server)success=SSL_set_alpn_protos(e->ssl,alpn,(unsigned int)length)==0;}}
  if(server){SSL_set_accept_state(e->ssl);SSL_CTX_set_alpn_select_cb(c->ctx,select_alpn,NULL);}else{
    SSL_set_connect_state(e->ssl);
    if(!JS_IsNull(argv[4])&&!JS_IsUndefined(argv[4])){const char *name=JS_ToCString(ctx,argv[4]);if(!name)success=0;else{if(*name)success=SSL_set_tlsext_host_name(e->ssl,name);JS_FreeCString(ctx,name);}}
  }
  if(argc>6&&!JS_IsNull(argv[6])&&!JS_IsUndefined(argv[6])){
    size_t n;uint8_t *bytes=JS_GetUint8Array(ctx,&n,argv[6]);if(!bytes&&JS_HasException(ctx))success=0;
    else{const unsigned char *p=bytes;SSL_SESSION *session=d2i_SSL_SESSION(NULL,&p,(long)n);if(!session)success=0;else{success=SSL_set_session(e->ssl,session);SSL_SESSION_free(session);}}
  }
  if(!success||JS_HasException(ctx)){SSL_free(e->ssl);free(e->alpn.data);free(e);return JS_HasException(ctx)?JS_EXCEPTION:JS_Throw(ctx,openssl_error(ctx,NULL));}
  JSValue object=JS_NewObjectClass(ctx,engine_class);if(JS_IsException(object)){SSL_free(e->ssl);free(e->alpn.data);free(e);return object;}JS_SetOpaque(object,e);return object;
}
static JSValue bio_bytes(JSContext *ctx,BIO *bio){char *data;long length=BIO_get_mem_data(bio,&data);if(length<0)return JS_ThrowInternalError(ctx,"TLS BIO read failed");JSValue bytes=JS_NewUint8ArrayCopy(ctx,(uint8_t *)data,(size_t)length);if(!JS_IsException(bytes)&&length)BIO_reset(bio);return bytes;}
static JSValue engine_step(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<3)return JS_ThrowTypeError(ctx,"TLS operation required");TLSEngine *e=get_engine(ctx,argv[0]);if(!e)return JS_EXCEPTION;
  int op;if(JS_ToInt32(ctx,&op,argv[1])<0)return JS_EXCEPTION;ERR_clear_error();
  if(op==0&&!JS_IsNull(argv[2])){size_t n;uint8_t *bytes=JS_GetUint8Array(ctx,&n,argv[2]);if(!bytes&&JS_HasException(ctx))return JS_EXCEPTION;if(n>INT_MAX||BIO_write(SSL_get_rbio(e->ssl),bytes,(int)n)!=(int)n)return JS_Throw(ctx,openssl_error(ctx,e->ssl));}
  if(op==4)BIO_set_mem_eof_return(SSL_get_rbio(e->ssl),0);
  JSValue result=JS_NewObject(ctx),error=JS_NULL,data=JS_NULL;size_t consumed=0;int rc=1,ssl_error=SSL_ERROR_NONE;bool ready=SSL_is_init_finished(e->ssl);
  if(JS_IsException(result))return result;
  if(!ready){rc=SSL_do_handshake(e->ssl);if(rc<=0)ssl_error=SSL_get_error(e->ssl,rc);}
  else if(op==1){size_t n;uint8_t *bytes=JS_GetUint8Array(ctx,&n,argv[2]);if(!bytes&&JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}rc=SSL_write_ex(e->ssl,bytes,n,&consumed);if(rc<=0)ssl_error=SSL_get_error(e->ssl,rc);}
  else if(op==2){rc=SSL_shutdown(e->ssl);if(rc<0)ssl_error=SSL_get_error(e->ssl,rc);}
  else if(op==3||op==4||op==0){unsigned char buffer[65536];size_t count=0;rc=SSL_read_ex(e->ssl,buffer,sizeof buffer,&count);if(rc>0)data=JS_NewUint8ArrayCopy(ctx,buffer,count);else ssl_error=SSL_get_error(e->ssl,rc);}
  if(ssl_error!=SSL_ERROR_NONE&&ssl_error!=SSL_ERROR_WANT_READ&&ssl_error!=SSL_ERROR_WANT_WRITE&&ssl_error!=SSL_ERROR_ZERO_RETURN)error=openssl_error(ctx,e->ssl);
  JS_SetPropertyStr(ctx,result,"output",bio_bytes(ctx,SSL_get_wbio(e->ssl)));JS_SetPropertyStr(ctx,result,"data",data);JS_SetPropertyStr(ctx,result,"error",error);
  JS_SetPropertyStr(ctx,result,"ready",JS_NewBool(ctx,SSL_is_init_finished(e->ssl)));JS_SetPropertyStr(ctx,result,"ended",JS_NewBool(ctx,(SSL_get_shutdown(e->ssl)&SSL_RECEIVED_SHUTDOWN)!=0));
  JS_SetPropertyStr(ctx,result,"consumed",JS_NewInt64(ctx,(int64_t)consumed));JS_SetPropertyStr(ctx,result,"pending",JS_NewBool(ctx,SSL_pending(e->ssl)>0||BIO_ctrl_pending(SSL_get_rbio(e->ssl))>0));
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static JSValue bio_string(JSContext *ctx,BIO *bio){char *text;long n=BIO_get_mem_data(bio,&text);return n<0?JS_ThrowInternalError(ctx,"TLS text BIO failed"):JS_NewStringLen(ctx,text,(size_t)n);}
static JSValue name_object(JSContext *ctx,const X509_NAME *name){
  JSValue result=JS_NewObject(ctx);if(JS_IsException(result))return result;
  for(int i=0;i<X509_NAME_entry_count(name);i++){
    const X509_NAME_ENTRY *entry=X509_NAME_get_entry(name,i);const ASN1_OBJECT *id=X509_NAME_ENTRY_get_object(entry);const char *key=OBJ_nid2sn(OBJ_obj2nid(id));char oid[128];if(!key){OBJ_obj2txt(oid,sizeof oid,id,1);key=oid;}
    unsigned char *text=NULL;int n=ASN1_STRING_to_UTF8(&text,X509_NAME_ENTRY_get_data(entry));if(n<0){JS_FreeValue(ctx,result);return JS_Throw(ctx,openssl_error(ctx,NULL));}
    JSValue value=JS_NewStringLen(ctx,(char *)text,(size_t)n),old=JS_GetPropertyStr(ctx,result,key);OPENSSL_free(text);
    if(JS_IsUndefined(old))JS_SetPropertyStr(ctx,result,key,value);
    else if(JS_IsArray(old)){JSValue length=JS_GetPropertyStr(ctx,old,"length");uint32_t count;JS_ToUint32(ctx,&count,length);JS_FreeValue(ctx,length);JS_SetPropertyUint32(ctx,old,count,value);}
    else{JSValue list=JS_NewArray(ctx);JS_SetPropertyUint32(ctx,list,0,JS_DupValue(ctx,old));JS_SetPropertyUint32(ctx,list,1,value);JS_SetPropertyStr(ctx,result,key,list);}JS_FreeValue(ctx,old);
  }return result;
}
static void alt_name(BIO *out,const unsigned char *text,int n){
  bool safe=true;for(int i=0;i<n;i++)if(text[i]<' '||text[i]>'~'||text[i]==','||text[i]=='"'||text[i]=='\\')safe=false;
  if(safe){BIO_write(out,text,n);return;}BIO_write(out,"\"",1);const char hex[]="0123456789abcdef";
  for(int i=0;i<n;i++){unsigned char c=text[i];if(c=='\\'||c=='"'){BIO_write(out,"\\",1);BIO_write(out,&c,1);}else if(c>=' '&&c<='~'&&c!=',')BIO_write(out,&c,1);else{char escaped[]={'\\','u','0','0',hex[c>>4],hex[c&15]};BIO_write(out,escaped,sizeof escaped);}}
  BIO_write(out,"\"",1);
}
static JSValue certificate(JSContext *ctx,X509 *cert){
  JSValue value=JS_NewObject(ctx);if(JS_IsException(value)||!cert)return value;
  JS_SetPropertyStr(ctx,value,"subject",name_object(ctx,X509_get_subject_name(cert)));JS_SetPropertyStr(ctx,value,"issuer",name_object(ctx,X509_get_issuer_name(cert)));
  JS_SetPropertyStr(ctx,value,"ca",JS_NewBool(ctx,X509_check_ca(cert)>0));BIO *bio=BIO_new(BIO_s_mem());if(!bio){JS_FreeValue(ctx,value);return JS_ThrowOutOfMemory(ctx);}
  ASN1_TIME_print(bio,X509_get0_notBefore(cert));JS_SetPropertyStr(ctx,value,"valid_from",bio_string(ctx,bio));BIO_reset(bio);ASN1_TIME_print(bio,X509_get0_notAfter(cert));JS_SetPropertyStr(ctx,value,"valid_to",bio_string(ctx,bio));BIO_reset(bio);
  GENERAL_NAMES *names=X509_get_ext_d2i(cert,NID_subject_alt_name,NULL,NULL);bool wrote=false;
  for(int i=0;names&&i<sk_GENERAL_NAME_num(names);i++){
    GENERAL_NAME *name=sk_GENERAL_NAME_value(names,i);if(name->type!=GEN_DNS&&name->type!=GEN_EMAIL&&name->type!=GEN_URI&&name->type!=GEN_IPADD)continue;
    if(wrote)BIO_write(bio,", ",2);wrote=true;
    if(name->type==GEN_IPADD){const unsigned char *bytes=ASN1_STRING_get0_data(name->d.ip);int n=ASN1_STRING_length(name->d.ip);BIO_puts(bio,"IP Address:");if(n==4)BIO_printf(bio,"%u.%u.%u.%u",bytes[0],bytes[1],bytes[2],bytes[3]);else if(n==16)for(int j=0;j<8;j++)BIO_printf(bio,j?":%X":"%X",(bytes[j*2]<<8)|bytes[j*2+1]);else BIO_printf(bio,"<invalid length=%d>",n);}
    else{ASN1_IA5STRING *text=name->type==GEN_DNS?name->d.dNSName:name->type==GEN_EMAIL?name->d.rfc822Name:name->d.uniformResourceIdentifier;BIO_puts(bio,name->type==GEN_DNS?"DNS:":name->type==GEN_EMAIL?"email:":"URI:");alt_name(bio,ASN1_STRING_get0_data(text),ASN1_STRING_length(text));}
  }
  if(names)JS_SetPropertyStr(ctx,value,"subjectaltname",bio_string(ctx,bio));GENERAL_NAMES_free(names);BIO_free(bio);
  unsigned int n;unsigned char digest[EVP_MAX_MD_SIZE];const EVP_MD *methods[]={EVP_sha1(),EVP_sha256(),EVP_sha512()};const char *keys[]={"fingerprint","fingerprint256","fingerprint512"};
  for(int i=0;i<3;i++)if(X509_digest(cert,methods[i],digest,&n)){char text[EVP_MAX_MD_SIZE*3];size_t at=0;for(unsigned int j=0;j<n;j++)at+=(size_t)snprintf(text+at,sizeof text-at,j?":%02X":"%02X",digest[j]);JS_SetPropertyStr(ctx,value,keys[i],JS_NewStringLen(ctx,text,at));}
  BIGNUM *serial=ASN1_INTEGER_to_BN(X509_get0_serialNumber(cert),NULL);char *serial_hex=serial?BN_bn2hex(serial):NULL;if(serial_hex)JS_SetPropertyStr(ctx,value,"serialNumber",JS_NewString(ctx,serial_hex));OPENSSL_free(serial_hex);BN_free(serial);
  int length=i2d_X509(cert,NULL);if(length>0){unsigned char *raw=malloc((size_t)length),*p=raw;if(!raw){JS_FreeValue(ctx,value);return JS_ThrowOutOfMemory(ctx);}i2d_X509(cert,&p);JS_SetPropertyStr(ctx,value,"raw",JS_NewUint8ArrayCopy(ctx,raw,(size_t)length));free(raw);}
  if(JS_HasException(ctx)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}return value;
}
static JSValue ssl_info(JSContext *ctx,SSL *ssl){
  JSValue value=JS_NewObject(ctx);if(JS_IsException(value))return value;
  long verification=SSL_get_verify_result(ssl);JS_SetPropertyStr(ctx,value,"verifyError",verification==X509_V_OK?JS_NULL:error_value(ctx,verify_code(verification),X509_verify_cert_error_string(verification)));
  X509 *peer=SSL_get1_peer_certificate(ssl);JS_SetPropertyStr(ctx,value,"peer",certificate(ctx,peer));X509_free(peer);JS_SetPropertyStr(ctx,value,"certificate",certificate(ctx,SSL_get_certificate(ssl)));
  const SSL_CIPHER *cipher=SSL_get_current_cipher(ssl);if(cipher){JSValue c=JS_NewObject(ctx);JS_SetPropertyStr(ctx,c,"name",JS_NewString(ctx,SSL_CIPHER_get_name(cipher)));JS_SetPropertyStr(ctx,c,"standardName",JS_NewString(ctx,SSL_CIPHER_standard_name(cipher)));JS_SetPropertyStr(ctx,c,"version",JS_NewString(ctx,SSL_CIPHER_get_version(cipher)));JS_SetPropertyStr(ctx,value,"cipher",c);}
  JS_SetPropertyStr(ctx,value,"protocol",SSL_is_init_finished(ssl)?JS_NewString(ctx,SSL_get_version(ssl)):JS_NULL);
  const unsigned char *protocol;unsigned int n;SSL_get0_alpn_selected(ssl,&protocol,&n);JS_SetPropertyStr(ctx,value,"alpn",n?JS_NewStringLen(ctx,(char *)protocol,n):JS_FALSE);
  const char *servername=SSL_get_servername(ssl,TLSEXT_NAMETYPE_host_name);JS_SetPropertyStr(ctx,value,"servername",servername?JS_NewString(ctx,servername):JS_FALSE);
  JS_SetPropertyStr(ctx,value,"reused",JS_NewBool(ctx,SSL_session_reused(ssl)));unsigned char finished[128];size_t size=SSL_get_finished(ssl,finished,sizeof finished);JS_SetPropertyStr(ctx,value,"finished",size?JS_NewUint8ArrayCopy(ctx,finished,size):JS_UNDEFINED);size=SSL_get_peer_finished(ssl,finished,sizeof finished);JS_SetPropertyStr(ctx,value,"peerFinished",size?JS_NewUint8ArrayCopy(ctx,finished,size):JS_UNDEFINED);
  if(JS_HasException(ctx)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}return value;
}
static JSValue engine_info(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<1)return JS_ThrowTypeError(ctx,"TLS resource required");TLSEngine *e=get_engine(ctx,argv[0]);return e?ssl_info(ctx,e->ssl):JS_EXCEPTION;
}
static JSValue close_engine(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){(void)self;if(argc<1)return JS_ThrowTypeError(ctx,"TLS resource required");TLSEngine *e=JS_GetOpaque2(ctx,argv[0],engine_class);if(!e)return JS_EXCEPTION;SSL_free(e->ssl);e->ssl=NULL;return JS_UNDEFINED;}
static JSValue export_key(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<3)return JS_ThrowTypeError(ctx,"TLS key export arguments required");TLSEngine *e=get_engine(ctx,argv[0]);if(!e)return JS_EXCEPTION;double requested;if(JS_ToFloat64(ctx,&requested,argv[1])<0)return JS_EXCEPTION;if(!isfinite(requested)||requested<0||requested>INT_MAX||trunc(requested)!=requested)return JS_ThrowRangeError(ctx,"Invalid export length");
  size_t label_size;const char *label=JS_ToCStringLen(ctx,&label_size,argv[2]);if(!label)return JS_EXCEPTION;size_t context_size=0;uint8_t *bytes=NULL;bool use=argc>3&&!JS_IsUndefined(argv[3]);if(use){bytes=JS_GetUint8Array(ctx,&context_size,argv[3]);if(!bytes&&JS_HasException(ctx)){JS_FreeCString(ctx,label);return JS_EXCEPTION;}}
  size_t size=(size_t)requested;uint8_t *output=malloc(size?size:1);if(!output){JS_FreeCString(ctx,label);return JS_ThrowOutOfMemory(ctx);}int ok=SSL_export_keying_material(e->ssl,output,size,label,label_size,bytes,context_size,use);JS_FreeCString(ctx,label);
  JSValue result=ok?JS_NewUint8ArrayCopy(ctx,output,size):JS_Throw(ctx,openssl_error(ctx,e->ssl));free(output);return result;
}
static JSValue tls_version(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){(void)self;(void)argc;(void)argv;return JS_NewString(ctx,OPENSSL_VERSION_STR);}
#include "tls-http.inc"
void dsh_tls_teardown(JSContext *ctx){(void)ctx;tls_http_teardown();X509_STORE_free(root_store);root_store=NULL;}
int dsh_tls_install(JSContext *ctx,JSValue host){
  OPENSSL_init_ssl(OPENSSL_INIT_NO_LOAD_CONFIG,NULL);JSRuntime *runtime=JS_GetRuntime(ctx);JS_NewClassID(runtime,&context_class);JS_NewClassID(runtime,&engine_class);
  JSClassDef c={.class_name="DshTLSContext",.finalizer=context_finalizer},e={.class_name="DshTLSEngine",.finalizer=engine_finalizer};if(JS_NewClass(runtime,context_class,&c)<0||JS_NewClass(runtime,engine_class,&e)<0)return -1;
  const struct{const char *name;JSCFunction *fn;int argc;} methods[]={{"tlsVersion",tls_version,0},{"tlsContext",create_context,1},{"tlsCreate",create_engine,7},{"tlsStep",engine_step,3},{"tlsInfo",engine_info,1},{"tlsClose",close_engine,1},{"tlsExportKey",export_key,4}};
  for(size_t i=0;i<sizeof methods/sizeof methods[0];i++)if(JS_SetPropertyStr(ctx,host,methods[i].name,JS_NewCFunction(ctx,methods[i].fn,methods[i].name,methods[i].argc))<0)return -1;
  JSValue factory=JS_Eval(ctx,dsh_tls_transport_script,dsh_tls_transport_script_end-dsh_tls_transport_script,"<native-tls>",JS_EVAL_TYPE_GLOBAL);if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"tlsFactory",factory)<0?-1:0;
}
