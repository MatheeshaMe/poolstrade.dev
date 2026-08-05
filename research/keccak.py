from Crypto.Hash import keccak
def k(s):
    h=keccak.new(digest_bits=256); h.update(s.encode()); return '0x'+h.hexdigest()
if __name__=='__main__':
    import sys
    for a in sys.argv[1:]: print(k(a), a)
