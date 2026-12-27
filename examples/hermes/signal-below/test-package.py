#!/usr/bin/env python3
"""Offline packaging/consistency tests; generated native-shaped exports are test doubles."""
import argparse, copy, hashlib, importlib.util, io, json, os, subprocess, sys, tempfile, zipfile
from unittest.mock import patch
from pathlib import Path
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output-dir',type=Path,help='Retain both generated test-only candidate ZIPs for cross-repository inspector tests.')
args=parser.parse_args()
if args.output_dir:args.output_dir.mkdir(parents=True,exist_ok=True)
root=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('builder',root/'build.py');builder=importlib.util.module_from_spec(spec);spec.loader.exec_module(builder)
def hash_json(value):return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
def signed_pins(child):
    pins=child['native']['pins'];pins['pins_hash']='sha256:'+hash_json({k:v for k,v in pins.items() if k!='pins_hash'})
def native_shape(contract, brief, output, grid=None):
    role='art' if grid else 'qa';job='test_only_job';draft='test_only_'+role;reviewer={'owner_id':'test_owner','project_id':'test_project'}
    input_hash='sha256:'+hash_json({'policy':'quoted_child_brief_only','brief':brief})
    result={'schema_version':'spawn.external-native-child-result.v1','job_id':job,'draft_id':draft,'step_id':role,'allocation_id':role+'_allocation','commission_id':role+'_commission','native_quote_hash':'sha256:'+'1'*64,'result_contract':contract,'state':'delivered','output':output,'output_hash':'sha256:'+hashlib.sha256(output.encode()).hexdigest(),'pixel_grid':grid,'charged_micro_usdc':'5','released_micro_usdc':'95','allocated_micro_usdc':'100'}
    result['result_hash']=hash_json(result)
    origin={k:result[k] for k in ('job_id','draft_id','step_id','allocation_id','result_contract')};origin.update(accepted_terms_hash='a'*64,plan_hash='b'*64,input_export_hash=input_hash)
    child={'step_id':role,'room_id':role+'_room','service_id':role+'_service','brief':brief,'input_export_hash':input_hash,'result_contract':contract,'state':'approved','reviewer':reviewer,'result':result,'review':{'decision':'approve','result_hash':result['result_hash'],'reviewer':reviewer,'review_hash':'c'*64},'native':{'pins':{'version':'spawn.external-native-child-pins.v1','origin':origin,'commission_id':result['commission_id'],'quote_hash':result['native_quote_hash'],'room_id':role+'_room','service_id':role+'_service'}}}
    signed_pins(child)
    return {'ok':True,'schema_version':'spawn.external-job-children.v1','job_id':job,'draft_id':draft,'installation_id':'test_installation','accepted_terms_hash':'a'*64,'plan_hash':'b'*64,'children':[child]}
with tempfile.TemporaryDirectory() as tmp:
    tmp=Path(tmp);package=tmp/'game.zip';exported=tmp/'source.html'
    subprocess.run(['python3',str(root/'build.py'),'--mode','fixture','--output',str(package)],check=True,capture_output=True)
    subprocess.run(['python3',str(root/'build.py'),'--mode','export-source','--output',str(exported)],check=True,capture_output=True)
    # A truncated flag is not the flag: --mod/--out must be a usage
    # error, not a fixture build to a destination never spelled.
    truncated=tmp/'truncated.zip'
    refused=subprocess.run(['python3',str(root/'build.py'),'--mod','fixture','--out',str(truncated)],capture_output=True,text=True)
    assert refused.returncode==2 and not truncated.exists(),refused.stderr
    with zipfile.ZipFile(package) as z:
        assert all(x.compress_type==zipfile.ZIP_STORED for x in z.infolist())
        report=json.loads(z.read('TEST-REPORT.json'));assert report['mode']=='fixture'
        assert z.read('index.html')==z.read('source-export.html')==exported.read_bytes()
        assert b'type="module"' not in z.read('index.html') and b'src="play.mjs"' not in z.read('index.html')
        for name,digest in report['file_sha256'].items():assert hashlib.sha256(z.read(name)).hexdigest()==digest,name
        assert report['source_export_bytes']<=4700
        assert json.loads(z.read('art-receipt.json'))['synthetic'] is True
        assert {'source/layout.mjs','source/game.mjs','source/play.mjs','source/index.html'}<=set(z.namelist())
    art_source=(root/'fixture-art.json').read_text();art=json.loads(art_source);source=exported.read_text()
    brief='Review exact runtime. Source SHA256 '+hashlib.sha256(source.encode()).hexdigest()+' Art SHA256 '+hashlib.sha256(art_source.encode()).hexdigest()+'\n'+source
    ar=native_shape('pixel_grid_v1','Create seven bounded original frames.',art_source,art);qr=native_shape('text_v1',brief,'Test-only source finding.')
    arp=tmp/'art-receipt.json';qrp=tmp/'qa-receipt.json'
    arp.write_text(json.dumps(ar));qrp.write_text(json.dumps(qr))
    candidate=tmp/'candidate.zip'
    subprocess.run(['python3',str(root/'build.py'),'--mode','candidate','--art',str(root/'fixture-art.json'),'--art-receipt',str(arp),'--qa-receipt',str(qrp),'--output',str(candidate)],check=True,capture_output=True)
    with zipfile.ZipFile(candidate) as z:assert json.loads(z.read('TEST-REPORT.json'))['provenance']['verification'].startswith('Structural consistency only')
    # A caller-owned art path may disappear after the single validated read.
    # Runtime replay and the final package must still use those captured bytes.
    changing_art=tmp/'changing-art.json';changing_art.write_bytes(art_source.encode())
    captured_package=tmp/'captured-art.zip';original_load=builder.load_art
    def capture_then_remove(path):
        captured=original_load(path)
        assert path==changing_art
        path.unlink()
        return captured
    with patch.object(builder,'load_art',capture_then_remove), patch.object(sys,'argv',[
        str(root/'build.py'),'--mode','candidate','--art',str(changing_art),
        '--art-receipt',str(arp),'--qa-receipt',str(qrp),'--output',str(captured_package)]), patch('sys.stdout',new_callable=io.StringIO):
        builder.main()
    assert not changing_art.exists()
    with zipfile.ZipFile(captured_package) as z:
        assert z.read('art.json')==art_source.encode()
        assert json.loads(z.read('TEST-REPORT.json'))['mode']=='candidate'
    # Naming an input as the output must refuse instead of destroying the
    # evidence it just packaged, directly or through a symlink/hard-link alias.
    receipt_bytes=arp.read_bytes();alias=tmp/'receipt-alias.json';alias.symlink_to(arp)
    hard_link=tmp/'receipt-hard-link.json';hard_link.hardlink_to(arp)
    for output in (arp,alias,hard_link):
        refused=subprocess.run(['python3',str(root/'build.py'),'--mode','candidate','--art',str(root/'fixture-art.json'),'--art-receipt',str(arp),'--qa-receipt',str(qrp),'--output',str(output)],capture_output=True,text=True)
        assert refused.returncode!=0 and 'must not overwrite' in refused.stderr,refused.stderr
        assert arp.read_bytes()==receipt_bytes
    # Checked-in build/test inputs must refuse as --output even when
    # candidate mode is given custom art/receipt inputs.
    for name in ("CONTROLS.txt","README.md","VERIFICATION.md","test.mjs",
                 "test-runtime.mjs","test-package.py","package.json",
                 "package-lock.json","fixture-art.json",
                 "fixture-art-receipt.json","fixture-qa-receipt.json"):
        refused=subprocess.run(["python3",str(root/"build.py"),"--mode","candidate",
            "--art",str(arp),"--art-receipt",str(arp),"--qa-receipt",str(qrp),
            "--output",str(root/name)],capture_output=True,text=True)
        assert refused.returncode!=0 and "must not overwrite" in refused.stderr,(name,refused.stderr)
    if args.output_dir:(args.output_dir/'exact-final-source.zip').write_bytes(candidate.read_bytes())
    cases=[]
    v=copy.deepcopy(qr);v['children'][0]['state']='awaiting_result_review';cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['result']['output']='changed';cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['review']['result_hash']='0'*64;cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['room_id']=ar['children'][0]['room_id'];v['children'][0]['native']['pins']['room_id']=v['children'][0]['room_id'];signed_pins(v['children'][0]);cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['lifecycle']={'is_current':False};cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['result']=[];cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['review']='approved';cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['native']='not-an-object';cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['native']['pins']=[];cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['lifecycle']=[];cases.append(v)
    v=copy.deepcopy(qr);v['children'][0]['native']['pins']['origin']=[];signed_pins(v['children'][0]);cases.append(v)
    v=copy.deepcopy(qr);v['synthetic']=True;cases.append(v)
    v=copy.deepcopy(qr);v['synthetic']=1;cases.append(v)
    v=copy.deepcopy(qr);v['synthetic']='true';cases.append(v)
    # Missing/None/empty pin and reviewer fields must not pass None==None equality.
    for field, pin_key in [('allocation_id', None), ('commission_id', 'commission_id'), ('native_quote_hash', 'quote_hash')]:
        for bad_val in (None, ''):
            v=copy.deepcopy(qr);c=v['children'][0]
            if bad_val is None: c['result'].pop(field, None)
            else: c['result'][field]=bad_val
            c['result']['result_hash']=hash_json({k:val for k,val in c['result'].items() if k!='result_hash'})
            c['review']['result_hash']=c['result']['result_hash']
            if pin_key is None:
                if bad_val is None: c['native']['pins']['origin'].pop(field, None)
                else: c['native']['pins']['origin'][field]=bad_val
            else:
                if bad_val is None: c['native']['pins'].pop(pin_key, None)
                else: c['native']['pins'][pin_key]=bad_val
            signed_pins(c);cases.append(v)
    for bad_rev in (None, '', {}):
        v=copy.deepcopy(qr);c=v['children'][0]
        if bad_rev is None: c.pop('reviewer', None);c['review'].pop('reviewer', None)
        else: c['reviewer']=bad_rev;c['review']['reviewer']=bad_rev
        cases.append(v)
    # Non-dict nested receipt sections must raise ValueError, not AttributeError.
    for mut in (
        lambda c: c.__setitem__('result', None),
        lambda c: c.__setitem__('review', []),
        lambda c: c.__setitem__('native', None),
        lambda c: c['native'].__setitem__('pins', None),
        lambda c: c['native']['pins'].__setitem__('origin', None),
        lambda c: c.__setitem__('lifecycle', 'current'),
    ):
        v=copy.deepcopy(qr);mut(v['children'][0]);cases.append(v)
    # Empty step_id must be rejected even when matched across child, result and origin.
    v=copy.deepcopy(qr);c=v['children'][0];c['step_id']='';c['result']['step_id']='';c['result']['result_hash']=hash_json({k:val for k,val in c['result'].items() if k!='result_hash'});c['review']['result_hash']=c['result']['result_hash'];c['native']['pins']['origin']['step_id']='';signed_pins(c);cases.append(v)
    v=copy.deepcopy(qr);c=v['children'][0];c['native']['pins']['origin']=None;signed_pins(c);cases.append(v)
    for invalid in cases:
        qrp.write_text(json.dumps(invalid))
        try:builder.validate_receipts(arp,qrp,art_source,art,source)
        except ValueError:pass
        else:raise AssertionError('invalid evidence accepted')
    # Empty installation_id shared by both receipts must be rejected.
    ar_empty_inst=copy.deepcopy(ar);qr_empty_inst=copy.deepcopy(qr)
    ar_empty_inst['installation_id']='';qr_empty_inst['installation_id']=''
    arp.write_text(json.dumps(ar_empty_inst));qrp.write_text(json.dumps(qr_empty_inst))
    try:builder.validate_receipts(arp,qrp,art_source,art,source)
    except ValueError:pass
    else:raise AssertionError('empty installation_id accepted')
    # Boolean/float pixel_grid values must not match integer art via Python == coercion.
    ar_bool_grid=copy.deepcopy(ar);bool_grid=copy.deepcopy(art)
    bool_grid['frames'][0]['pixels']=[bool(p) if p in (0,1) else p for p in bool_grid['frames'][0]['pixels']]
    ar_bool_grid['children'][0]['result']['pixel_grid']=bool_grid
    ar_bool_grid['children'][0]['result']['result_hash']=hash_json({k:val for k,val in ar_bool_grid['children'][0]['result'].items() if k!='result_hash'})
    ar_bool_grid['children'][0]['review']['result_hash']=ar_bool_grid['children'][0]['result']['result_hash']
    arp.write_text(json.dumps(ar_bool_grid));qrp.write_text(json.dumps(qr))
    try:builder.validate_receipts(arp,qrp,art_source,art,source)
    except ValueError:pass
    else:raise AssertionError('boolean pixel_grid accepted via Python == coercion')
    arp.write_text(json.dumps(ar));qrp.write_text(json.dumps(qr))
    # A float pixel equal to an integer must also be rejected by canonical comparison.
    ar_float_grid=copy.deepcopy(ar);float_grid=copy.deepcopy(art)
    float_grid['frames'][0]['pixels'][0]=float(float_grid['frames'][0]['pixels'][0])
    ar_float_grid['children'][0]['result']['pixel_grid']=float_grid
    ar_float_grid['children'][0]['result']['result_hash']=hash_json({k:val for k,val in ar_float_grid['children'][0]['result'].items() if k!='result_hash'})
    ar_float_grid['children'][0]['review']['result_hash']=ar_float_grid['children'][0]['result']['result_hash']
    arp.write_text(json.dumps(ar_float_grid));qrp.write_text(json.dumps(qr))
    try:builder.validate_receipts(arp,qrp,art_source,art,source)
    except ValueError:pass
    else:raise AssertionError('float pixel_grid accepted via Python == coercion')
    arp.write_text(json.dumps(ar));qrp.write_text(json.dumps(qr))
    for stale_source,stale_art in [(source+'\n',art_source),(source,art_source+'\n')]:
        try:builder.validate_receipts(arp,qrp,stale_art,art,stale_source)
        except ValueError:pass
        else:raise AssertionError('unreviewed source/art bytes accepted')
    reviewed=source.replace('Signal Below','Signal Before',1)
    assert reviewed!=source
    reviewed_path=tmp/'reviewed.html';reviewed_path.write_bytes(reviewed.encode())
    reviewed_brief='Review exact runtime. Source SHA256 '+hashlib.sha256(reviewed.encode()).hexdigest()+' Art SHA256 '+hashlib.sha256(art_source.encode()).hexdigest()+'\n'+reviewed
    earlier_qa=native_shape('text_v1',reviewed_brief,'Test-only finding: restore the agreed game title.')
    qrp.write_text(json.dumps(earlier_qa))
    try:builder.validate_receipts(arp,qrp,art_source,art,source)
    except ValueError:pass
    else:raise AssertionError('post-QA edit silently accepted as reviewed final source')
    fix_report={'schema_version':'spawn.local-game-fixes.v1','reviewed_source_sha256':hashlib.sha256(reviewed.encode()).hexdigest(),
                'delivered_source_sha256':hashlib.sha256(source.encode()).hexdigest(),
                'fixes':[{'finding':'QA title mismatch','change':'Restore Signal Below in the delivered title.',
                          'validation':'Run complete simulation and compiled keyboard/pointer routes on final bytes.'}]}
    fix_path=tmp/'fixes.json';fix_path.write_text(json.dumps(fix_report))
    command=['python3',str(root/'build.py'),'--mode','candidate','--art',str(root/'fixture-art.json'),'--art-receipt',str(arp),
             '--qa-receipt',str(qrp),'--qa-source',str(reviewed_path),'--fix-report',str(fix_path),'--output',str(candidate)]
    subprocess.run(command,check=True,capture_output=True)
    with zipfile.ZipFile(candidate) as z:
        assert z.read('index.html')==z.read('source-export.html')==source.encode()
        assert z.read('qa/reviewed-source.html')==reviewed.encode()
        assert z.read('art-receipt.json')==arp.read_bytes() and z.read('qa-receipt.json')==qrp.read_bytes()
        report=json.loads(z.read('TEST-REPORT.json'))
        assert report['qa_provenance']['independent_review_covers_delivered_source'] is False
        assert report['qa_provenance']['reviewed_source_sha256']==fix_report['reviewed_source_sha256']
        assert report['qa_provenance']['delivered_source_sha256']==fix_report['delivered_source_sha256']
        assert 'not independently reviewed' in report['qa_scope']
        assert b'-' in z.read('qa/local-fixes.diff.txt') and b'+' in z.read('qa/local-fixes.diff.txt')
        for name,digest in report['file_sha256'].items():assert hashlib.sha256(z.read(name)).hexdigest()==digest,name
    if args.output_dir:(args.output_dir/'post-qa-fixes.zip').write_bytes(candidate.read_bytes())
    for key,value in [('reviewed_source_sha256','0'*64),('delivered_source_sha256','0'*64),('fixes',[])]:
        changed={**fix_report,key:value};fix_path.write_text(json.dumps(changed))
        try:builder.post_qa_evidence(reviewed_path,fix_path,source)
        except ValueError:pass
        else:raise AssertionError('unbound or empty post-QA change report accepted')
    fix_path.write_text(json.dumps(fix_report))
    reviewed_path.write_bytes((reviewed+'\r\n').encode())
    try:builder.post_qa_evidence(reviewed_path,fix_path,source)
    except ValueError:pass
    else:raise AssertionError('changed reviewed source bytes accepted')
    missing_report=command[:command.index('--fix-report')]+command[command.index('--output'):]
    assert subprocess.run(missing_report,capture_output=True).returncode!=0
    for before,after in [('<html>x</html>\r\n','<html>x</html>\n'),('<html>x</html>','<html>x</html>\n'),('<html>x</html>\n','<html>x</html>')]:
        reviewed_path.write_bytes(before.encode())
        fix_path.write_text(json.dumps({**fix_report,'reviewed_source_sha256':hashlib.sha256(before.encode()).hexdigest(),
                                       'delivered_source_sha256':hashlib.sha256(after.encode()).hexdigest()}))
        _,files,_=builder.post_qa_evidence(reviewed_path,fix_path,after)
        diff=files['qa/local-fixes.diff.txt']
        assert b'@@ ' in diff and b'-<html>x</html>' in diff and b'+<html>x</html>' in diff
        if not before.endswith('\n') or not after.endswith('\n'):assert b'\\ No newline at end of file' in diff
        if '\r\n' in before:assert b'-<html>x</html>\r\n' in diff
    # The 1 MiB input cap must bound the read itself, not just stat(): a
    # symlink to /dev/zero stats as 0 bytes, so a stat-then-read_text
    # load_json would stream it into memory without limit instead of
    # refusing the supplied export.
    zero_link=tmp/'zero-receipt.json';zero_link.symlink_to('/dev/zero')
    try:builder.load_json(zero_link)
    except ValueError:pass
    else:raise AssertionError('unbounded /dev/zero export accepted by load_json')
    try:builder.post_qa_evidence(zero_link,fix_path,source)
    except ValueError:pass
    else:raise AssertionError('unbounded /dev/zero reviewed source accepted')
    # An export under the 1 MiB cap can still nest deep enough to exhaust
    # the JSON decoder's recursion; load_json must refuse it as invalid
    # input (ValueError, which main reports cleanly), not crash with a
    # RecursionError traceback.
    deep=tmp/'deep-receipt.json';deep.write_text('['*100000+']'*100000)
    try:builder.load_json(deep)
    except ValueError:pass
    else:raise AssertionError('deeply nested export accepted by load_json')
    # The depth refusal must not depend on the decoder's recursion limit
    # (Python 3.14 parses deep nesting): a merely 200-deep export, far
    # beyond any valid art/receipt shape, is refused too, while brackets
    # inside a string value do not count toward the depth.
    deep200=tmp/'deep200-receipt.json';deep200.write_text('['*200+']'*200)
    try:builder.load_json(deep200)
    except ValueError:pass
    else:raise AssertionError('200-deep export accepted by load_json')
    bracketed=tmp/'bracketed-receipt.json';bracketed.write_text('{"a":"'+'['*200+'"}')
    assert builder.load_json(bracketed)=={'a':'['*200}
    # Bounded input reads: a FIFO stats as size 0, so a stat-then-read
    # bound blocks forever on it; an oversized export must be refused
    # from the bytes read, not loaded whole first.
    if hasattr(os,'mkfifo'):
        fifo=tmp/'input.fifo';os.mkfifo(fifo)
        for load in (lambda:builder.load_json(fifo),
                     lambda:builder.load_art(fifo),
                     lambda:builder.post_qa_evidence(fifo,fix_path,source)):
            try:load()
            except ValueError:pass
            else:raise AssertionError('FIFO input accepted or read')
    oversized=tmp/'oversized.json';oversized.write_bytes(b'{' + b' '*(1024*1024) + b'}')
    try:builder.load_json(oversized)
    except ValueError:pass
    else:raise AssertionError('oversized input export accepted')
print('PASS exact final-source and explicit post-QA-fix packages, canonical ZIP, source hashes, retained two receipts, local final-byte tests and expanded provenance/argument rejection cases; no authenticity assertion')
