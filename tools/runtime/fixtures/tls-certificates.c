/* Real short-lived certificates for independent Node/native TLS controls. */
#include <openssl/pem.h>
#include <openssl/err.h>
#include <openssl/x509v3.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void require(int ok){if(!ok){ERR_print_errors_fp(stderr);exit(1);}}
static EVP_PKEY *key(void){EVP_PKEY *value=EVP_PKEY_Q_keygen(NULL,NULL,"EC","prime256v1");require(value!=NULL);return value;}
static void extension(X509 *cert,X509 *issuer,int nid,const char *text){X509V3_CTX context;X509V3_set_ctx(&context,issuer,cert,NULL,NULL,0);X509_EXTENSION *ext=X509V3_EXT_conf_nid(NULL,&context,nid,(char *)text);require(ext!=NULL);require(X509_add_ext(cert,ext,-1));X509_EXTENSION_free(ext);}
static X509 *issue(EVP_PKEY *key,X509 *issuer,EVP_PKEY *signer,const char *cn,long serial,int ca,int expired,int badsan,int client){
 X509 *cert=X509_new();require(cert!=NULL);require(X509_set_version(cert,2));require(ASN1_INTEGER_set(X509_get_serialNumber(cert),serial));require(X509_gmtime_adj(X509_getm_notBefore(cert),expired?-172800:-3600)!=NULL);require(X509_gmtime_adj(X509_getm_notAfter(cert),expired?-86400:31536000)!=NULL);require(X509_set_pubkey(cert,key));
 X509_NAME *name=X509_NAME_new();require(name!=NULL);require(X509_NAME_add_entry_by_txt(name,"CN",MBSTRING_UTF8,(const unsigned char *)cn,-1,-1,0));require(X509_set_subject_name(cert,name));require(X509_set_issuer_name(cert,issuer?X509_get_subject_name(issuer):name));X509_NAME_free(name);
 extension(cert,issuer?issuer:cert,NID_basic_constraints,ca?"critical,CA:TRUE":"critical,CA:FALSE");extension(cert,issuer?issuer:cert,NID_key_usage,ca?"critical,keyCertSign,cRLSign,digitalSignature":"critical,digitalSignature");
 if(!ca){extension(cert,issuer,NID_ext_key_usage,client?"clientAuth":"serverAuth");if(!client&&!badsan)extension(cert,issuer,NID_subject_alt_name,"DNS:localhost,IP:127.0.0.1,IP:::1");}
 if(badsan){GENERAL_NAMES *names=sk_GENERAL_NAME_new_null();GENERAL_NAME *n=GENERAL_NAME_new();require(names&&n);n->type=GEN_DNS;n->d.dNSName=ASN1_IA5STRING_new();require(n->d.dNSName!=NULL);require(ASN1_STRING_set(n->d.dNSName,"evil.example, DNS:localhost",-1));require(sk_GENERAL_NAME_push(names,n));require(X509_add1_ext_i2d(cert,NID_subject_alt_name,names,0,X509V3_ADD_DEFAULT));GENERAL_NAMES_free(names);}
 require(X509_sign(cert,signer?signer:key,EVP_sha256())>0);return cert;
}
static BIO *file(const char *dir,const char *name){size_t n=strlen(dir)+strlen(name)+2;char *path=malloc(n);require(path!=NULL);snprintf(path,n,"%s/%s",dir,name);int fd=open(path,O_WRONLY|O_CREAT|O_EXCL,0600);free(path);require(fd>=0);BIO *bio=BIO_new_fd(fd,BIO_CLOSE);require(bio!=NULL);return bio;}
static void write_pair(const char *dir,const char *prefix,EVP_PKEY *key,X509 *cert){char name[80];snprintf(name,sizeof name,"%s-key.pem",prefix);BIO *bio=file(dir,name);require(PEM_write_bio_PrivateKey(bio,key,NULL,NULL,0,NULL,NULL));BIO_free(bio);snprintf(name,sizeof name,"%s-cert.pem",prefix);bio=file(dir,name);require(PEM_write_bio_X509(bio,cert));BIO_free(bio);}
int main(int argc,char **argv){require(argc==2);EVP_PKEY *ca_key=key(),*server_key=key(),*client_key=key(),*other_key=key();X509 *ca=issue(ca_key,NULL,NULL,"dsh TLS control CA",1,1,0,0,0),*other=issue(other_key,NULL,NULL,"dsh other CA",1,1,0,0,0),*server=issue(server_key,ca,ca_key,"localhost",2,0,0,0,0),*client=issue(client_key,ca,ca_key,"dsh client",3,0,0,0,1),*expired=issue(server_key,ca,ca_key,"localhost",4,0,1,0,0),*bad=issue(server_key,ca,ca_key,"localhost",5,0,0,1,0);
 X509 *numeric=X509_dup(server);require(numeric!=NULL);int san=X509_get_ext_by_NID(numeric,NID_subject_alt_name,-1);require(san>=0);X509_EXTENSION_free(X509_delete_ext(numeric,san));extension(numeric,ca,NID_subject_alt_name,"DNS:127.0.0.1");require(ASN1_INTEGER_set(X509_get_serialNumber(numeric),6));require(X509_sign(numeric,ca_key,EVP_sha256())>0);write_pair(argv[1],"numeric-dns",server_key,numeric);X509_free(numeric);
 write_pair(argv[1],"ca",ca_key,ca);write_pair(argv[1],"other",other_key,other);write_pair(argv[1],"server",server_key,server);write_pair(argv[1],"client",client_key,client);write_pair(argv[1],"expired",server_key,expired);write_pair(argv[1],"bad-san",server_key,bad);BIO *bio=file(argv[1],"encrypted-key.pem");require(PEM_write_bio_PrivateKey(bio,server_key,EVP_aes_256_cbc(),(const unsigned char *)"control secret",14,NULL,NULL));BIO_free(bio);bio=file(argv[1],"nul-encrypted-key.pem");const unsigned char nul_password[]={'c','o','n','t','r','o','l',0,'s','e','c','r','e','t'};require(PEM_write_bio_PrivateKey(bio,server_key,EVP_aes_256_cbc(),nul_password,sizeof nul_password,NULL,NULL));BIO_free(bio);
 bio=file(argv[1],"client-encrypted-key.pem");require(PEM_write_bio_PrivateKey(bio,client_key,EVP_aes_256_cbc(),(const unsigned char *)"control secret",14,NULL,NULL));BIO_free(bio);
 X509_free(ca);X509_free(other);X509_free(server);X509_free(client);X509_free(expired);X509_free(bad);EVP_PKEY_free(ca_key);EVP_PKEY_free(server_key);EVP_PKEY_free(client_key);EVP_PKEY_free(other_key);return 0;
}
